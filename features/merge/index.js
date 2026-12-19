/*
 * Rollertools feature: merge tab (Merge calculator).
 * Registers a hub tab through RollertoolsTabs.registerTab.
 *
 * All merge math lives in ./logic.js. Recipe values are user-editable
 * assumptions (RollerCoin merge recipes/fees are not in the cached catalog).
 * Miner stats come from the cached catalog items; when the catalog module does
 * not expose an item list we read its IndexedDB cache / existing /api/v1/catalog
 * endpoint (no new endpoints).
 */
(function () {
  "use strict";

  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;
  const ui = globalThis.RollertoolsUI;
  const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.merge;
  if (!ui || !logic) return;
  const { h, setStatus } = ui;

  const IDB_NAME = "rollertools";
  const IDB_STORE = "catalog";
  const IDB_KEY = "current";

  function safeColor(value) {
    return typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value.trim()) ? value.trim() : null;
  }

  function readCachedCatalogItems() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      try {
        if (typeof indexedDB === "undefined") {
          finish(null);
          return;
        }
        const request = indexedDB.open(IDB_NAME, 1);
        request.onerror = () => finish(null);
        request.onblocked = () => finish(null);
        request.onupgradeneeded = () => {
          /* Do not create schema here; let the catalog module own it. */
        };
        request.onsuccess = () => {
          const db = request.result;
          try {
            if (!db.objectStoreNames.contains(IDB_STORE)) {
              db.close();
              finish(null);
              return;
            }
            const tx = db.transaction(IDB_STORE, "readonly");
            const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
            req.onsuccess = () => {
              const value = req.result;
              db.close();
              finish(value && Array.isArray(value.items) ? value.items : null);
            };
            req.onerror = () => {
              db.close();
              finish(null);
            };
          } catch (_error) {
            try {
              db.close();
            } catch (_closeError) {
              /* ignore */
            }
            finish(null);
          }
        };
      } catch (_error) {
        finish(null);
      }
    });
  }

  function registerTab() {
    registry.registerTab({
      id: "merge",
      label: "Merge",
      order: 20,
      create(panel, ctx) {
        const catalog = ctx.catalog || null;
        const market = ctx.market || null;
        const api = ctx.api || null;

        let disposed = false;
        let restored = false;
        let state = logic.defaultState();
        let groups = [];
        let catalogItems = [];
        let catalogItemsKey = "";
        let itemsRequest = 0;
        let catalogLoading = false;
        let catalogError = "";
        let searchQuery = "";
        let saveTimer = null;
        let marketTimer = null;
        let lastSavedJson = "";
        let applying = false;
        const recipeRows = new Map();

        /* ----------------------------- DOM ------------------------------ */

        const panelPill = h("span", { class: "rt-pill", text: "Estimated · editable recipe" });
        const head = h(
          "div",
          { class: "rt-panel__head" },
          h(
            "div",
            {},
            h("h2", { text: "Merge calculator" }),
            h("p", {
              class: "rt-panel__sub",
              text: "Compare a miner's catalog levels, estimate merge parts + fees, and find the best-value step per extra PH.",
            })
          ),
          panelPill
        );

        const assumptionsNote = h(
          "p",
          { class: "rt-note rt-merge-note" },
          h("strong", { text: "Assumptions: " }),
          "RollerCoin merge recipes and fees are not included in the catalog. The recipe matrix below is a saved, editable placeholder — adjust parts, part prices, merge fees and any forge discount to match your game."
        );

        const catalogStatus = h("div", { class: "rt-inline-status", role: "status" });

        const searchInput = h("input", {
          type: "text",
          id: "rt-merge-search",
          placeholder: "Search miners…",
          autocomplete: "off",
          "aria-label": "Search miners",
        });
        const minerSelect = h("select", { id: "rt-merge-miner", "aria-label": "Select miner" });
        const minerForm = h(
          "div",
          { class: "rt-form rt-merge-miner-form" },
          h("div", { class: "rt-field" }, h("label", { for: "rt-merge-search", text: "Search miners" }), searchInput),
          h("div", { class: "rt-field" }, h("label", { for: "rt-merge-miner", text: "Miner" }), minerSelect)
        );

        const summary = h("div", { class: "rt-merge-summary" });
        const ladderHost = h("div", { class: "rt-merge-table-wrap" });
        const recommendLine = h("div", { class: "rt-inline-status", role: "status" });

        const discountInput = h("input", {
          type: "number",
          id: "rt-merge-discount",
          min: "0",
          max: "100",
          step: "0.5",
          inputmode: "decimal",
          "aria-label": "Forge level discount percent",
        });
        const discountField = h(
          "div",
          { class: "rt-field rt-merge-discount" },
          h("label", { for: "rt-merge-discount", text: "Forge-level discount %" }),
          discountInput,
          h("span", { class: "rt-hint", text: "Applied to merge fees only; 0–100%." })
        );

        const recipeHead = h("h3", { text: "Recipe assumptions" });
        const recipeNote = h(
          "p",
          { class: "rt-note" },
          "Edit per target rarity. Common is the base level and has no merge row. When live order books have enough listings, part costs automatically use the cheapest required quantity (e.g. 100 parts = the 100 cheapest asks); the manual part price is the fallback."
        );
        const recipeHost = h("div", { class: "rt-merge-table-wrap" });

        const saveButton = h("button", { type: "button", class: "rt-btn rt-btn--cyan", text: "Save inputs" });
        const liveButton = h("button", { type: "button", class: "rt-btn rt-btn--ghost", text: "Use live asks" });
        const resetButton = h("button", { type: "button", class: "rt-btn rt-btn--ghost", text: "Reset assumptions" });
        const actions = h("div", { class: "rt-form__actions rt-merge-actions" }, saveButton, liveButton, resetButton);
        const saveStatus = h("div", { class: "rt-inline-status", role: "status" });

        panel.replaceChildren(
          head,
          assumptionsNote,
          catalogStatus,
          minerForm,
          summary,
          ladderHost,
          recommendLine,
          recipeHead,
          recipeNote,
          discountField,
          recipeHost,
          actions,
          saveStatus
        );

        /* ------------------------- Storage/state ------------------------ */

        function serializeState() {
          return {
            selectedMiner: state.selectedMiner,
            recipe: logic.normalizeRecipe(state.recipe),
            discountPercent: logic.normalizeDiscount(state.discountPercent),
          };
        }

        function applyStateToInputs() {
          applying = true;
          try {
            discountInput.value = String(state.discountPercent);
            for (const rarity of logic.MERGE_RARITIES) {
              const refs = recipeRows.get(rarity);
              if (!refs) continue;
              const row = state.recipe[rarity];
              refs.partRarity.value = row.partRarity;
              refs.parts.value = String(row.parts);
              refs.partPrice.value = String(row.partPriceRlt);
              refs.mergeFee.value = String(row.mergeFeeRlt);
            }
          } finally {
            applying = false;
          }
        }

        function applySelectionFromCatalog() {
          if (!groups.length) return;
          const exists = groups.some((group) => group.name === state.selectedMiner);
          if (!exists) state.selectedMiner = groups[0].name;
        }

        async function restoreState() {
          let stored = null;
          try {
            if (api && typeof api.storageGet === "function") {
              const values = await api.storageGet(logic.STORAGE_KEY);
              stored = values ? values[logic.STORAGE_KEY] : null;
            }
          } catch (_error) {
            stored = null;
          }
          if (disposed) return;
          if (stored && typeof stored === "object") {
            state = logic.normalizeState(stored);
            lastSavedJson = JSON.stringify(serializeState());
          }
          restored = true;
          applyStateToInputs();
          applySelectionFromCatalog();
          renderAll();
        }

        async function saveNow(message) {
          if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
          }
          const payload = serializeState();
          state = logic.normalizeState(payload);
          lastSavedJson = JSON.stringify(payload);
          try {
            if (api && typeof api.storageSet === "function") {
              await api.storageSet({ [logic.STORAGE_KEY]: payload });
            }
            if (!disposed) setStatus(saveStatus, message || "Saved merge calculator inputs.", "ok");
          } catch (error) {
            if (!disposed) setStatus(saveStatus, `Could not save: ${String((error && error.message) || error)}`, "error");
          }
        }

        function scheduleSave() {
          if (!restored || disposed) return;
          if (saveTimer) clearTimeout(saveTimer);
          setStatus(saveStatus, "Unsaved changes…", "info");
          saveTimer = setTimeout(() => {
            saveTimer = null;
            saveNow("Saved merge calculator inputs.");
          }, 300);
        }

        /* ------------------------ Catalog items ------------------------- */

        function catalogState() {
          if (!catalog || typeof catalog.getState !== "function") return { loaded: false, attempted: false };
          try {
            return catalog.getState() || { loaded: false, attempted: false };
          } catch (_error) {
            return { loaded: false, attempted: false };
          }
        }

        async function fetchCatalogItemsViaApi() {
          if (!api || typeof api.api !== "function") throw new Error("API bridge unavailable");
          const res = await api.api("/api/v1/catalog", { timeoutMs: 60000 });
          if (!res || !res.ok || !res.data) {
            throw new Error((res && res.error) || `Catalog request failed (HTTP ${(res && res.status) || "?"})`);
          }
          let items = null;
          if (catalog && typeof catalog.parseCatalogPayload === "function") {
            const parsed = catalog.parseCatalogPayload(res.data);
            if (parsed && Array.isArray(parsed.items)) items = parsed.items;
          }
          if (!items) {
            const data = res.data;
            const root = data.catalog && typeof data.catalog === "object" && !Array.isArray(data.catalog) ? data.catalog : data;
            if (Array.isArray(root.items)) items = root.items;
            else if (Array.isArray(data.items)) items = data.items;
          }
          if (!items) throw new Error("Catalog response did not contain an items list");
          return items;
        }

        async function syncCatalogItems(force) {
          if (disposed) return;
          const s = catalogState();
          const key = `${s.version || ""}|${s.updatedAt || ""}|${s.count || 0}|${s.fetchedAt || 0}`;
          if (!force && catalogItemsKey === key && catalogItems.length) {
            renderCatalogStatus();
            return;
          }
          if (!s.loaded && !s.attempted && !catalogItems.length) {
            catalogLoading = true;
            renderCatalogStatus();
            return;
          }
          const requestId = ++itemsRequest;
          catalogLoading = true;
          catalogError = "";
          renderCatalogStatus();

          let items = null;
          // Prefer the catalog module's in-memory items, then its IndexedDB cache.
          if (catalog && typeof catalog.listItems === "function") {
            try {
              const listed = catalog.listItems();
              if (Array.isArray(listed) && listed.length) items = listed;
            } catch (_error) {
              /* fall back to cache */
            }
          }
          if ((!items || !items.length) && s.loaded) items = await readCachedCatalogItems();
          if (disposed || requestId !== itemsRequest) return;

          if (!items || !items.length) {
            try {
              items = await fetchCatalogItemsViaApi();
            } catch (error) {
              if (disposed || requestId !== itemsRequest) return;
              catalogLoading = false;
              catalogError = String((error && error.message) || error || "Catalog items unavailable");
              renderAll();
              return;
            }
          }
          if (disposed || requestId !== itemsRequest) return;

          catalogItems = Array.isArray(items) ? items : [];
          catalogItemsKey = key;
          groups = logic.groupMiners(catalogItems);
          catalogLoading = false;
          catalogError = "";
          applySelectionFromCatalog();
          renderAll();
        }

        /* --------------------------- Rendering -------------------------- */

        function renderCatalogStatus() {
          if (disposed) return;
          const s = catalogState();
          if (catalogLoading && !groups.length) {
            setStatus(catalogStatus, "Loading cached catalog…", "info");
            return;
          }
          if (catalogError) {
            setStatus(catalogStatus, `Catalog items unavailable: ${catalogError}`, "error");
            return;
          }
          if (!groups.length) {
            if (!s.loaded) {
              setStatus(catalogStatus, s.error ? `Catalog unavailable: ${s.error}` : "Waiting for cached catalog…", s.error ? "error" : "info");
            } else {
              setStatus(catalogStatus, `Catalog loaded (${s.count || 0} items) but no miner items were found.`, "info");
            }
            return;
          }
          const parts = [`${groups.length} miners`, `${catalogItems.length} catalog items`];
          if (s.source) parts.push(`source: ${s.source}`);
          if (s.updatedAt) parts.push(`updated: ${String(s.updatedAt)}`);
          setStatus(catalogStatus, `Catalog: ${parts.join(" · ")}`, "ok");
        }

        function renderMinerOptions() {
          if (disposed) return;
          minerSelect.replaceChildren();
          if (!groups.length) {
            minerSelect.disabled = true;
            minerSelect.append(
              h("option", {
                value: "",
                text: catalogLoading ? "Loading catalog…" : "No miners available",
              })
            );
            return;
          }
          const filtered = groups.filter((group) => !searchQuery || group.name.toLowerCase().includes(searchQuery));
          if (!filtered.length) {
            minerSelect.disabled = true;
            minerSelect.append(h("option", { value: "", text: "No miners match your search" }));
            return;
          }
          minerSelect.disabled = false;
          for (const group of filtered) {
            const levels = group.levels.map((v) => `L${v.level}`).join(" → ");
            minerSelect.append(
              h("option", {
                value: group.name,
                text: `${group.name} (${group.levels.length} level${group.levels.length === 1 ? "" : "s"}: ${levels})`,
              })
            );
          }
          if (!filtered.some((group) => group.name === state.selectedMiner)) {
            state.selectedMiner = filtered[0].name;
            scheduleSave();
          }
          minerSelect.value = state.selectedMiner;
        }

        function selectedGroup() {
          return groups.find((group) => group.name === state.selectedMiner) || null;
        }

        function renderSummary() {
          if (disposed) return;
          summary.replaceChildren();
          const group = selectedGroup();
          if (!group) {
            summary.append(
              h("span", {
                class: "rt-note",
                text: catalogLoading ? "Loading miners from the cached catalog…" : "No miner selected.",
              })
            );
            return;
          }
          const levels = group.levels;
          const maxPower = levels.reduce((best, v) => (v.power !== null && (best === null || v.power > best) ? v.power : best), null);
          const maxBonus = levels.reduce(
            (best, v) => (v.bonusPercent !== null && (best === null || v.bonusPercent > best) ? v.bonusPercent : best),
            null
          );
          const base = levels[0];
          const top = levels[levels.length - 1];
          summary.append(
            h("span", { class: "rt-pill", text: group.name }),
            h("span", { class: "rt-pill", text: `${levels.length} level${levels.length === 1 ? "" : "s"} (L${base.level}–L${top.level})` }),
            h("span", { class: "rt-pill", text: `Max power: ${maxPower === null ? "—" : logic.formatNumber(maxPower)}` }),
            h("span", { class: "rt-pill", text: `Max bonus: ${maxBonus === null ? "—" : logic.formatPercent(maxBonus)}` })
          );
        }

        function tableCell(content, className) {
          const td = h("td", { class: className || "" });
          if (content && typeof content === "object" && content.nodeType) td.append(content);
          else td.textContent = content;
          return td;
        }

        function renderLadder() {
          if (disposed) return;
          const group = selectedGroup();
          const partCostFor = ({ partRarity, parts }) => {
            if (!partRarity || !parts) return null;
            const component = logic.findPartComponent(catalogItems, partRarity);
            if (!component || !component.itemId || !market || typeof market.getBook !== "function") return null;
            const book = market.getBook("mutation_component", component.itemId, "RLT");
            if (!book || !Array.isArray(book.levels) || typeof logic.cheapestPartsCost !== "function") return null;
            const cost = logic.cheapestPartsCost(book.levels, parts);
            if (!cost || !cost.complete) return null;
            return { costRlt: cost.costRlt, filled: cost.filled, need: cost.need, component };
          };
          const ladder = logic.computeMergeLadder(group ? group.levels : [], {
            recipe: state.recipe,
            discountPercent: state.discountPercent,
            partCostFor,
          });

          ladderHost.replaceChildren();
          if (!ladder.rows.length) {
            ladderHost.append(
              h("p", { class: "rt-note rt-merge-empty", text: catalogLoading ? "Loading miner levels…" : "Select a miner with level data to see its ladder." })
            );
            setStatus(recommendLine, "No ladder to compare yet.", "info");
            return;
          }

          const columns = [
            "Level",
            "Rarity",
            "Power",
            "Bonus %",
            "Cells",
            "Power gain",
            "Est. RLT/PH",
            "Parts cost",
            "Merge fee",
            "Total cost",
            "Cumulative",
            "RLT/extra PH",
            "Effective RLT/PH",
          ];
          const table = h("table", { class: "rt-merge-table" });
          const thead = h("thead", {}, h("tr", {}, columns.map((label) => h("th", { scope: "col", text: label }))));
          const tbody = h("tbody");

          for (const row of ladder.rows) {
            const tr = h("tr", { class: row.recommended ? "is-recommended" : "" });
            const levelCell = h("td", { class: "rt-merge-level" });
            levelCell.append(h("span", { text: `L${row.level}` }));
            if (row.recommended) levelCell.append(h("span", { class: "rt-badge rt-badge--ok", text: "Best" }));
            tr.append(levelCell);

            const rarityPill = h("span", { class: "rt-pill", text: row.rarity });
            const color = safeColor(row.rarityColor);
            if (color) rarityPill.style.color = color;
            tr.append(tableCell(rarityPill));

            tr.append(
              tableCell(
                row.power === null
                  ? "—"
                  : `${logic.formatNumber(row.power)}${row.powerPh !== null ? ` (${logic.formatPowerPh(row.powerPh)})` : ""}`
              )
            );
            tr.append(tableCell(row.bonusPercent === null ? "—" : logic.formatPercent(row.bonusPercent)));
            tr.append(tableCell(row.cells === null ? "—" : logic.formatNumber(row.cells)));
            tr.append(
              tableCell(
                row.isBase
                  ? "—"
                  : row.powerGain === null
                    ? "—"
                    : `+${logic.formatNumber(row.powerGain)}${
                        row.powerGainPh !== null ? ` (+${logic.formatPowerPh(row.powerGainPh)})` : ""
                      }`
              )
            );
            tr.append(tableCell(logic.formatRltPerPh(row.rltPerPhAtLevel)));
            tr.append(tableCell(row.isBase ? "—" : logic.formatRlt(row.partCost)));
            tr.append(tableCell(row.isBase ? "—" : logic.formatRlt(row.mergeFee)));
            tr.append(tableCell(row.isBase ? "0 RLT" : logic.formatRlt(row.totalCost)));
            tr.append(tableCell(logic.formatRlt(row.cumulativeCost)));
            tr.append(tableCell(logic.formatRltPerPh(row.costPerExtraPh)));
            tr.append(tableCell(logic.formatRltPerPh(row.effectiveRltPerPh)));
            tbody.append(tr);
          }

          table.append(thead, tbody);
          ladderHost.append(table);

          if (ladder.recommendedRow) {
            const best = ladder.recommendedRow;
            setStatus(
              recommendLine,
              `Recommended best value: Level ${best.level} (${best.rarity}) — ${logic.formatRlt(best.totalCost)} for +${
                best.powerGain !== null ? logic.formatNumber(best.powerGain) : "?"
              } power (${logic.formatRltPerPh(best.costPerExtraPh)} per extra PH).`,
              "ok"
            );
          } else if (ladder.rows.length <= 1) {
            setStatus(recommendLine, "Only one level is present for this miner — nothing to merge.", "info");
          } else {
            setStatus(
              recommendLine,
              "No usable cost per extra PH with the current recipe/power values. Check parts, power and recipe inputs.",
              "info"
            );
          }
        }

        function buildRecipeRows() {
          recipeRows.clear();
          const table = h("table", { class: "rt-merge-table rt-merge-recipe-table" });
          const columns = ["Target rarity", "Part rarity", "Parts qty", "Part price (RLT)", "Merge fee (RLT)", "Live mutation part"];
          table.append(h("thead", {}, h("tr", {}, columns.map((label) => h("th", { scope: "col", text: label })))));
          const tbody = h("tbody");

          for (const rarity of logic.MERGE_RARITIES) {
            const row = state.recipe[rarity];
            const partRarity = h("select", { "aria-label": `${rarity} part rarity` });
            for (const optionRarity of logic.RARITIES) {
              partRarity.append(h("option", { value: optionRarity, text: optionRarity }));
            }
            partRarity.value = row.partRarity;

            const parts = h("input", {
              type: "number",
              min: "0",
              step: "1",
              inputmode: "decimal",
              "aria-label": `${rarity} parts required`,
            });
            const partPrice = h("input", {
              type: "number",
              min: "0",
              step: "any",
              inputmode: "decimal",
              "aria-label": `${rarity} part price in RLT`,
            });
            const mergeFee = h("input", {
              type: "number",
              min: "0",
              step: "any",
              inputmode: "decimal",
              "aria-label": `${rarity} merge fee in RLT`,
            });
            parts.value = String(row.parts);
            partPrice.value = String(row.partPriceRlt);
            mergeFee.value = String(row.mergeFeeRlt);

            const liveHint = h("span", { class: "rt-hint rt-merge-live-hint", text: "—" });
            const liveBtn = h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost rt-btn--small",
              text: "Use ask",
              disabled: true,
            });
            const liveCell = h("div", { class: "rt-merge-live" }, liveHint, liveBtn);

            function onNumberInput(field, input) {
              if (applying) return;
              state.recipe[rarity][field] = Math.max(0, logic.toFiniteNumber(input.value, 0) || 0);
              renderLadder();
              scheduleSave();
            }

            parts.addEventListener("input", () => onNumberInput("parts", parts));
            partPrice.addEventListener("input", () => onNumberInput("partPriceRlt", partPrice));
            mergeFee.addEventListener("input", () => onNumberInput("mergeFeeRlt", mergeFee));

            function normalizeDisplay(field, input) {
              const value = state.recipe[rarity][field];
              state.recipe[rarity][field] = value;
              input.value = String(value);
              renderLadder();
              scheduleSave();
            }
            parts.addEventListener("change", () => normalizeDisplay("parts", parts));
            partPrice.addEventListener("change", () => normalizeDisplay("partPriceRlt", partPrice));
            mergeFee.addEventListener("change", () => normalizeDisplay("mergeFeeRlt", mergeFee));

            partRarity.addEventListener("change", () => {
              state.recipe[rarity].partRarity = logic.canonicalRarity(partRarity.value, "Common");
              updateLiveHint(rarity);
              renderLadder();
              scheduleSave();
            });

            liveBtn.addEventListener("click", () => useLiveAsk(rarity));

            const targetCell = h("td", {}, h("span", { class: "rt-pill", text: rarity }));
            tbody.append(
              h(
                "tr",
                {},
                targetCell,
                tableCell(partRarity),
                tableCell(parts),
                tableCell(partPrice),
                tableCell(mergeFee),
                tableCell(liveCell)
              )
            );
            recipeRows.set(rarity, { partRarity, parts, partPrice, mergeFee, liveHint, liveBtn });
          }

          table.append(tbody);
          recipeHost.replaceChildren(table);
        }

        /* ---------------------------- Live asks ------------------------- */

        function getLiveAsk(component) {
          if (!component || !component.itemId || !market || typeof market.getBestAsk !== "function") return null;
          try {
            const ask = market.getBestAsk("mutation_component", component.itemId, "RLT");
            if (!ask || !Number.isFinite(Number(ask.priceRlt))) return null;
            return ask;
          } catch (_error) {
            return null;
          }
        }

        function updateLiveHint(rarity) {
          const refs = recipeRows.get(rarity);
          if (!refs) return;
          const partRarity = state.recipe[rarity].partRarity;
          const component = logic.findPartComponent(catalogItems, partRarity);
          if (!component) {
            refs.liveHint.textContent = `No ${partRarity} mutation_component in catalog`;
            refs.liveBtn.disabled = true;
            refs.liveBtn.title = "Manual part price in use.";
            return;
          }
          const ask = getLiveAsk(component);
          refs.liveBtn.disabled = false;
          refs.liveBtn.title = `Use live ${partRarity} ask for ${component.name}`;
          const partsQty = Number(state.recipe[rarity].parts) || 0;
          let cheapestText = "";
          try {
            if (partsQty > 0 && market && typeof market.getBook === "function" && typeof logic.cheapestPartsCost === "function") {
              const book = market.getBook("mutation_component", component.itemId, "RLT");
              const cost = book && Array.isArray(book.levels) ? logic.cheapestPartsCost(book.levels, partsQty) : null;
              if (cost && cost.complete) cheapestText = ` · ${partsQty} cheapest: ${logic.formatRlt(cost.costRlt)}`;
              else if (cost && cost.filled > 0) cheapestText = ` · only ${cost.filled}/${partsQty} listed`;
              else cheapestText = ` · no listings yet`;
            }
          } catch (_error) {
            cheapestText = "";
          }
          refs.liveHint.textContent = ask
            ? `${component.name}: ${logic.formatRlt(ask.priceRlt)} ask${cheapestText}`
            : `${component.name}: no live ask yet${cheapestText}`;
        }

        function updateLiveHints() {
          for (const rarity of logic.MERGE_RARITIES) updateLiveHint(rarity);
        }

        function applyAskToRarity(rarity, component, ask) {
          const refs = recipeRows.get(rarity);
          const value = logic.toFiniteNumber(ask && ask.priceRlt, null);
          if (!refs || value === null || value < 0) return false;
          const rounded = Number(value.toPrecision(8));
          state.recipe[rarity].partPriceRlt = rounded;
          refs.partPrice.value = String(rounded);
          return true;
        }

        function useLiveAsk(rarity) {
          const partRarity = state.recipe[rarity].partRarity;
          const component = logic.findPartComponent(catalogItems, partRarity);
          if (!component) {
            setStatus(saveStatus, `No ${partRarity} mutation_component is shown in the cached catalog; keep the manual price.`, "error");
            return;
          }
          const ask = getLiveAsk(component);
          if (!ask) {
            setStatus(saveStatus, `No live ask yet for ${component.name}; manual price kept.`, "error");
            updateLiveHint(rarity);
            return;
          }
          applyAskToRarity(rarity, component, ask);
          renderLadder();
          updateLiveHints();
          scheduleSave();
          setStatus(saveStatus, `Updated ${rarity} part price to ${logic.formatRlt(ask.priceRlt)} from the live ask.`, "ok");
        }

        function useAllLiveAsks() {
          let updated = 0;
          const names = [];
          for (const rarity of logic.MERGE_RARITIES) {
            const partRarity = state.recipe[rarity].partRarity;
            const component = logic.findPartComponent(catalogItems, partRarity);
            if (!component) continue;
            const ask = getLiveAsk(component);
            if (!ask) continue;
            if (applyAskToRarity(rarity, component, ask)) {
              updated += 1;
              names.push(component.name);
            }
          }
          if (!updated) {
            setStatus(saveStatus, "No live mutation_component asks available for the catalog parts in this recipe; manual prices kept.", "error");
            updateLiveHints();
            return;
          }
          renderLadder();
          updateLiveHints();
          scheduleSave();
          setStatus(saveStatus, `Updated ${updated} part price${updated === 1 ? "" : "s"} from live asks (${names.join(", ")}).`, "ok");
        }

        /* --------------------------- Render all ------------------------- */

        function renderAll() {
          if (disposed) return;
          renderCatalogStatus();
          renderMinerOptions();
          renderSummary();
          renderLadder();
          updateLiveHints();
        }

        /* ---------------------------- Events ---------------------------- */

        searchInput.addEventListener("input", () => {
          searchQuery = searchInput.value.trim().toLowerCase();
          const previous = state.selectedMiner;
          renderMinerOptions();
          renderSummary();
          renderLadder();
          if (state.selectedMiner !== previous) scheduleSave();
        });

        minerSelect.addEventListener("change", () => {
          if (!minerSelect.value) return;
          state.selectedMiner = minerSelect.value;
          renderSummary();
          renderLadder();
          scheduleSave();
        });

        discountInput.addEventListener("input", () => {
          if (applying) return;
          state.discountPercent = logic.normalizeDiscount(discountInput.value);
          renderLadder();
          scheduleSave();
        });
        discountInput.addEventListener("change", () => {
          state.discountPercent = logic.normalizeDiscount(discountInput.value);
          discountInput.value = String(state.discountPercent);
          renderLadder();
          scheduleSave();
        });

        saveButton.addEventListener("click", () => {
          saveNow("Saved merge calculator inputs.");
        });

        resetButton.addEventListener("click", () => {
          const selected = state.selectedMiner;
          state = logic.defaultState();
          state.selectedMiner = selected;
          applyStateToInputs();
          applySelectionFromCatalog();
          renderAll();
          saveNow("Reset recipe assumptions to defaults and saved.");
        });

        liveButton.addEventListener("click", useAllLiveAsks);

        /* --------------------------- Lifecycle -------------------------- */

        buildRecipeRows();
        applyStateToInputs();
        renderAll();
        restoreState();
        syncCatalogItems(false);

        function handleCatalogChange() {
          syncCatalogItems(false);
        }

        function handleMarketChange() {
          if (marketTimer) return;
          marketTimer = setTimeout(() => {
            marketTimer = null;
            if (disposed) return;
            updateLiveHints();
            renderLadder();
          }, 350);
        }

        function handleStorageChange(changes) {
          if (disposed || !changes || !changes[logic.STORAGE_KEY]) return;
          const next = changes[logic.STORAGE_KEY].newValue;
          const nextJson = JSON.stringify(next || null);
          if (nextJson === lastSavedJson) return;
          state = logic.normalizeState(next);
          lastSavedJson = next && typeof next === "object" ? JSON.stringify(logic.normalizeState(next)) : "";
          restored = true;
          applyStateToInputs();
          applySelectionFromCatalog();
          renderAll();
        }

        function unmount() {
          disposed = true;
          itemsRequest += 1;
          if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
          }
          if (marketTimer) {
            clearTimeout(marketTimer);
            marketTimer = null;
          }
          recipeRows.clear();
        }

        return {
          onActivate() {
            renderAll();
          },
          onDeactivate() {},
          onStorageChange: handleStorageChange,
          onCatalogChange: handleCatalogChange,
          onMarketChange: handleMarketChange,
          unmount,
        };
      },
    });
  }

  registerTab();
})();
