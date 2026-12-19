/*
 * Rollertools feature: league tab (League rewards + promotion calculator).
 * Registers a hub tab through RollertoolsTabs.registerTab.
 *
 * Pure math lives in logic.js (globalThis.RollertoolsFeatureLogic.league).
 * This file only builds the DOM, handles events and persists inputs under
 * storage.local `leagueCalculator`.
 */
(function () {
  "use strict";
  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;

  registry.registerTab({
    id: "league",
    label: "League",
    order: 30,
    create(panel, ctx) {
      const ui = (ctx && ctx.ui) || globalThis.RollertoolsUI;
      const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.league;
      const h = ui && ui.h;
      if (!panel || !h || !logic) {
        if (panel && h) {
          panel.replaceChildren(
            h("p", { class: "rt-notice", text: "League calculator is unavailable (logic module not loaded)." })
          );
        }
        return {};
      }

      const storageKey = logic.STORAGE_KEY || "leagueCalculator";
      let state = logic.createDefaultState();
      let unmounted = false;
      let saveTimer = null;
      let profileInfo = null;
      let profileLoading = false;

      /* ------------------------------ Header ------------------------------ */

      const header = h(
        "div",
        { class: "rt-panel__head" },
        h(
          "div",
          null,
          h("h2", { text: "League rewards & promotion" }),
          h(
            "p",
            { class: "rt-panel__sub" },
            "Check which RollerCoin league your mining power places you in, how much more power you need to promote, and estimate coin rewards. ",
            h("strong", { text: "Reward rates are editable example estimates, not live RollerCoin data." })
          )
        ),
        h("span", { class: "rt-pill", text: "Estimates" })
      );

      const ratesNotice = h(
        "p",
        { class: "rt-notice" },
        "RollerCoin league reward pools are not available offline. The default rate table below is an example starting point only — replace it with current values from the game. Rewards are calculated at your entered power with rates in coins per day per Ph/s."
      );

      const warningNotice = h(
        "p",
        { class: "rt-notice rt-league-warning" },
        h("strong", { text: "Heads up: " }),
        logic.PROMOTION_WARNING
      );

      /* --------------------------- Promotion UI --------------------------- */

      const powerInput = h("input", {
        id: "rt-league-power",
        type: "text",
        inputmode: "decimal",
        placeholder: "e.g. 250 Ph/s, 1.5 Eh/s, 0.25 Zh/s",
        autocomplete: "off",
        spellcheck: "false",
        oninput: onPowerInput,
      });
      const powerField = h(
        "div",
        { class: "rt-field" },
        h("label", { for: "rt-league-power", text: "Mining power" }),
        powerInput,
        h("span", {
          class: "rt-hint",
          text: "Accepts Ph/s, Eh/s, Zh/s, Th/s or Gh/s. A plain number is read as Ph/s.",
        })
      );
      const promotionEl = h("div", { class: "rt-league-results" });
      const promotionSection = h(
        "section",
        { class: "rt-league-section" },
        h(
          "div",
          { class: "rt-league-section__head" },
          h("h3", { text: "Promotion calculator" }),
          h("span", { class: "rt-hint", text: "Thresholds in Ph/s, with Eh/s and Zh/s for large leagues" })
        ),
        h("div", { class: "rt-form" }, powerField),
        promotionEl
      );

      /* ----------------------------- Reward UI ---------------------------- */

      const coinSelect = h(
        "select",
        { id: "rt-league-coin", onchange: onCoinChange },
        logic.COINS.map((coin) => h("option", { value: coin.id, text: `${coin.id} — ${coin.name}` }))
      );
      const coinField = h(
        "div",
        { class: "rt-field" },
        h("label", { for: "rt-league-coin", text: "Reward coin" }),
        coinSelect
      );

      const priceInput = h("input", {
        id: "rt-league-price",
        type: "text",
        inputmode: "decimal",
        placeholder: "Optional, e.g. 0.05",
        autocomplete: "off",
        spellcheck: "false",
        oninput: onPriceInput,
      });
      const priceField = h(
        "div",
        { class: "rt-field" },
        h("label", { for: "rt-league-price", text: "Coin USD price (optional)" }),
        priceInput,
        h("span", { class: "rt-hint", text: "Used only to show estimated USD value; leave blank to skip USD." })
      );

      const rewardEl = h("div", { class: "rt-league-results" });
      const rewardSection = h(
        "section",
        { class: "rt-league-section" },
        h("h3", { text: "Reward calculator" }),
        h("div", { class: "rt-form" }, coinField, priceField),
        rewardEl
      );

      /* --------------------------- Rate table UI -------------------------- */

      const resetRatesBtn = h(
        "button",
        { type: "button", class: "rt-btn rt-btn--ghost rt-league-reset", onclick: resetRates },
        "Reset example rates"
      );
      const rateGrid = h("div", { class: "rt-league-rate-grid" });
      const rateTitle = h("h3", { text: "Editable league rate table" });
      const rateSection = h(
        "section",
        { class: "rt-league-section" },
        h("div", { class: "rt-league-section__head" }, rateTitle, resetRatesBtn),
        h(
          "p",
          { class: "rt-note" },
          "Rates are coins per day per Ph/s for the selected coin. Defaults are example estimates only — edit any league to match current game data (divide a known daily reward by the Ph/s power that earned it). Values are saved in this browser."
        ),
        rateGrid
      );

      /* --------------------------- Profile lookup ------------------------- */

      const profileInput = h("input", {
        id: "rt-league-profile",
        type: "text",
        placeholder: "Profile code or rollercoin.com/p/... URL",
        autocomplete: "off",
        spellcheck: "false",
        oninput: onProfileInput,
      });
      const profileBtn = h(
        "button",
        { type: "button", class: "rt-btn rt-btn--ghost rt-league-reset", onclick: onFetchProfile },
        "Load profile"
      );
      const profileStatus = h("p", { class: "rt-inline-status", role: "status" });
      const profileCard = h("div", { class: "rt-league-profile-card" });
      const profileSection = h(
        "section",
        { class: "rt-league-section" },
        h("h3", { text: "Public profile lookup (optional)" }),
        h(
          "p",
          { class: "rt-note" },
          "Loads a public RollerCoin profile to show its display name and league. Public profiles do not include mining power, so power stays manual and is never overwritten."
        ),
        h(
          "div",
          { class: "rt-league-profile-form" },
          h(
            "div",
            { class: "rt-field" },
            h("label", { for: "rt-league-profile", text: "Public profile code or URL" }),
            profileInput
          ),
          profileBtn
        ),
        profileStatus,
        profileCard
      );

      panel.replaceChildren(header, ratesNotice, warningNotice, promotionSection, rewardSection, rateSection, profileSection);

      /* ------------------------------- Helpers ---------------------------- */

      function statCard(label, value, detail) {
        return h(
          "div",
          { class: "rt-status-card rt-league-card" },
          h("span", { class: "rt-league-card__label", text: label }),
          h("div", { class: "rt-league-card__value", text: value }),
          detail ? h("p", { class: "rt-league-card__detail", text: detail }) : null
        );
      }

      function currentTier() {
        return state.powerPh === null ? null : logic.getTierForPower(state.powerPh);
      }

      /* ------------------------------ Rendering --------------------------- */

      function renderPromotion() {
        const promo = logic.getPromotionInfo(state.powerPh);
        if (!promo.valid) {
          const message = state.powerInput.trim()
            ? "Power format not recognized. Enter a non-negative number with an optional unit, e.g. 250 Ph/s, 1.5 Eh/s or 0.25 Zh/s."
            : "Enter your mining power to see your current league, next league and power needed to promote.";
          promotionEl.replaceChildren(h("p", { class: "rt-note rt-league-empty", text: message }));
          return;
        }

        const powerText = logic.formatPower(promo.powerPh);
        const exactPower = `${logic.formatNumber(promo.powerPh, 3)} Ph/s`;
        const cards = h(
          "div",
          { class: "rt-status-grid rt-league-cards" },
          statCard("Current league", promo.current.name, logic.formatTierRangeDual(promo.current)),
          statCard(
            "Next league",
            promo.next ? promo.next.name : "Top league",
            promo.next ? logic.formatTierRangeDual(promo.next) : "No higher league"
          ),
          statCard(
            "Power needed to promote",
            promo.next ? logic.formatPower(promo.powerNeeded) : "—",
            promo.next ? `Next threshold: ${logic.formatNumber(promo.next.minPh, 3)} Ph/s` : "Already in LEGEND"
          ),
          statCard(
            "Your power",
            powerText,
            exactPower === powerText ? `In ${promo.current.name}` : `Exact: ${exactPower}`
          )
        );

        const pct = Math.round(promo.progress * 1000) / 10;
        const progress = h(
          "div",
          {
            class: "rt-league-progress",
            role: "progressbar",
            "aria-label": "Progress toward next league",
            "aria-valuemin": "0",
            "aria-valuemax": "100",
            "aria-valuenow": String(pct),
          },
          h("div", { class: "rt-league-progress__fill", style: `width:${pct}%` })
        );
        const progressNote = promo.next
          ? `${logic.formatNumber(pct, 1)}% of the way from ${promo.current.name} (${logic.formatPower(
              promo.current.minPh
            )}) to ${promo.next.name} (${logic.formatPower(promo.next.minPh)}).`
          : `You are in ${promo.current.name}, the highest league.`;

        promotionEl.replaceChildren(
          cards,
          h(
            "div",
            { class: "rt-league-progress-row" },
            progress,
            h("span", { class: "rt-hint", text: progressNote })
          ),
          promo.next
            ? h(
                "p",
                { class: "rt-note rt-league-warn-inline" },
                `Promoting to ${promo.next.name} needs ${logic.formatPower(promo.powerNeeded)} more. ${logic.PROMOTION_WARNING}`
              )
            : null
        );
      }

      function renderRewards() {
        if (state.powerPh === null) {
          rewardEl.replaceChildren(
            h("p", {
              class: "rt-note rt-league-empty",
              text: "Enter a valid mining power above to estimate rewards.",
            })
          );
          return;
        }

        const coin = state.coin;
        const price = Object.prototype.hasOwnProperty.call(state.prices, coin) ? state.prices[coin] : null;
        const cmp = logic.compareLeagues({
          powerPh: state.powerPh,
          coin,
          rates: state.rates,
          priceUsd: price,
        });
        if (!cmp.valid) {
          rewardEl.replaceChildren(h("p", { class: "rt-notice", text: cmp.error || "Unable to calculate rewards." }));
          return;
        }

        const cur = cmp.current;
        const cards = h(
          "div",
          { class: "rt-status-grid rt-league-cards" },
          statCard(
            "League & rate",
            cur.tier.name,
            `${logic.formatRateForInput(cur.ratePerPhPerDay)} ${coin} per day per Ph/s`
          ),
          statCard(
            "Estimated daily",
            `${logic.formatCoinAmount(cur.daily, coin)} ${coin}`,
            cur.usdDaily === null ? "Add an optional USD price to see USD value" : `≈ ${logic.formatUsd(cur.usdDaily)}`
          ),
          statCard(
            "Estimated monthly (30d)",
            `${logic.formatCoinAmount(cur.monthly, coin)} ${coin}`,
            cur.usdMonthly === null
              ? "Add an optional USD price to see USD value"
              : `≈ ${logic.formatUsd(cur.usdMonthly)}`
          )
        );

        const children = [cards];

        if (cmp.next) {
          const headers = [
            "League",
            `Rate (${coin}/day per Ph/s)`,
            `Daily (${coin})`,
            `Monthly 30d (${coin})`,
            "USD / day",
          ];
          const rows = [
            { entry: cur, cls: "is-current", name: `${cur.tier.name} (current)` },
            { entry: cmp.next, cls: "is-next", name: `${cmp.next.tier.name} (next)` },
          ];
          const table = h(
            "div",
            { class: "rt-league-table-wrap" },
            h(
              "table",
              { class: "rt-league-table" },
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  headers.map((text) => h("th", { scope: "col", text }))
                )
              ),
              h(
                "tbody",
                null,
                rows.map(({ entry, cls, name }) =>
                  h(
                    "tr",
                    { class: cls },
                    h("th", { scope: "row", text: name }),
                    h("td", { text: logic.formatRateForInput(entry.ratePerPhPerDay) }),
                    h("td", { text: logic.formatCoinAmount(entry.daily, coin) }),
                    h("td", { text: logic.formatCoinAmount(entry.monthly, coin) }),
                    h("td", { text: entry.usdDaily === null ? "—" : logic.formatUsd(entry.usdDaily) })
                  )
                )
              )
            )
          );

          const sign = (value) => (value > 0 ? "+" : "");
          let deltaText = `${sign(cmp.dailyDelta)}${logic.formatCoinAmount(cmp.dailyDelta, coin)} ${coin}/day (${sign(
            cmp.monthlyDelta
          )}${logic.formatCoinAmount(cmp.monthlyDelta, coin)} ${coin}/30d)`;
          if (cmp.percentDaily !== null) {
            const pct = cmp.percentDaily * 100;
            deltaText += ` — ${sign(pct)}${logic.formatNumber(pct, 1)}% vs current`;
          }
          if (cmp.usdMonthlyDelta !== null) {
            deltaText += `, ${sign(cmp.usdMonthlyDelta)}${logic.formatUsd(cmp.usdMonthlyDelta)} USD/30d`;
          }

          children.push(
            h("h3", { text: `Current vs next league at ${logic.formatPower(cur.powerPh)}` }),
            table,
            h("p", { class: "rt-note rt-league-delta" }, `Estimated next-league difference: ${deltaText}.`),
            h("p", {
              class: "rt-hint",
              text: "Compares both leagues at the same power using your editable rates. A promotion changes the reward pool; actual rewards may be higher or lower.",
            })
          );
        } else {
          children.push(
            h("p", {
              class: "rt-note",
              text: "You are in LEGEND, the highest league — there is no next league to compare.",
            })
          );
        }

        rewardEl.replaceChildren(...children);
      }

      function updateRateHighlight() {
        const tier = currentTier();
        const currentId = tier ? tier.id : null;
        for (const row of rateGrid.querySelectorAll(".rt-league-rate-row")) {
          row.classList.toggle("is-current", row.getAttribute("data-tier") === currentId);
        }
      }

      function renderRateTable() {
        rateTitle.textContent = `Editable league rate table — ${state.coin} (coins/day per Ph/s)`;
        const ratesForCoin = logic.getRatesForCoin(state.rates, state.coin);
        const rows = logic.TIERS.map((tier) => {
          const rateInput = h("input", {
            type: "text",
            inputmode: "decimal",
            autocomplete: "off",
            spellcheck: "false",
            "aria-label": `${tier.name} rate in ${state.coin} per day per Ph/s`,
            oninput: (event) => handleRateInput(tier.id, event.target),
            onchange: (event) => finalizeRateInput(tier.id, event.target),
          });
          rateInput.value = logic.formatRateForInput(ratesForCoin[tier.id]);
          return h(
            "div",
            {
              class: "rt-league-rate-row",
              "data-tier": tier.id,
              title: logic.formatTierRangeDual(tier),
            },
            h(
              "div",
              { class: "rt-league-rate-row__tier" },
              h("span", { class: "rt-league-rate-row__name", text: tier.name }),
              h("span", { class: "rt-league-rate-row__range", text: logic.formatTierRangeShort(tier) })
            ),
            rateInput,
            h("span", { class: "rt-league-rate-row__unit", text: `${state.coin}/d` })
          );
        });
        rateGrid.replaceChildren(...rows);
        updateRateHighlight();
      }

      function renderProfile() {
        const profile = profileInfo;
        if (!profile) {
          profileCard.replaceChildren();
          return;
        }
        const safeUrl = ui.safeHttpUrl || ctx.safeHttpUrl;
        const avatarSrc = safeUrl && profile.avatarUrl ? safeUrl(profile.avatarUrl) : null;
        const initial = ((profile.name || "?").trim().slice(0, 1) || "?").toUpperCase();
        const avatar = h(
          "div",
          { class: "rt-profile-card__avatar" },
          avatarSrc ? h("img", { src: avatarSrc, alt: "", loading: "lazy" }) : initial
        );
        const tier = profile.leagueTitle ? logic.getTierByTitle(profile.leagueTitle) : null;
        const leagueBits = [];
        if (profile.leagueTitle) leagueBits.push(`Public league: ${profile.leagueTitle}`);
        if (tier) leagueBits.push(logic.formatTierRangeDual(tier));
        const profileUrl = `https://rollercoin.com/p/${encodeURIComponent(profile.profileCode || "")}/`;
        const openBtn =
          typeof ctx.openTab === "function"
            ? h(
                "button",
                {
                  type: "button",
                  class: "rt-btn rt-btn--ghost rt-league-reset",
                  onclick: () => ctx.openTab(profileUrl),
                },
                "Open profile"
              )
            : null;
        profileCard.replaceChildren(
          h(
            "div",
            { class: "rt-profile-card" },
            avatar,
            h(
              "div",
              { class: "rt-profile-card__body" },
              h("h3", { text: profile.name || profile.profileCode || "RollerCoin user" }),
              h("p", {
                class: "rt-note",
                text: leagueBits.join(" · ") || "League not listed in the public profile.",
              })
            ),
            openBtn
          )
        );
      }

      function syncPriceInput() {
        const price = state.prices[state.coin];
        priceInput.value = price === undefined || price === null ? "" : String(price);
      }

      function syncInputs() {
        powerInput.value = state.powerInput;
        profileInput.value = state.profileCode;
        coinSelect.value = state.coin;
        syncPriceInput();
      }

      function renderAll() {
        syncInputs();
        renderPromotion();
        renderRateTable();
        renderRewards();
      }

      /* --------------------------- Event handlers ------------------------- */

      function onPowerInput() {
        state.powerInput = powerInput.value;
        state.powerPh = logic.parsePowerInput(state.powerInput);
        renderPromotion();
        updateRateHighlight();
        renderRewards();
        scheduleSave();
      }

      function onCoinChange() {
        state.coin = coinSelect.value;
        syncPriceInput();
        renderRateTable();
        renderRewards();
        scheduleSave();
      }

      function onPriceInput() {
        const raw = priceInput.value;
        if (!raw.trim()) {
          delete state.prices[state.coin];
        } else {
          const parsed = logic.parseRateInput(raw);
          if (parsed === null) return;
          state.prices[state.coin] = parsed;
        }
        renderRewards();
        scheduleSave();
      }

      function setRateOverride(tierId, value) {
        if (!state.rates[state.coin]) state.rates[state.coin] = {};
        state.rates[state.coin][tierId] = value;
      }

      function deleteRateOverride(tierId) {
        const coinRates = state.rates[state.coin];
        if (!coinRates) return;
        delete coinRates[tierId];
        if (Object.keys(coinRates).length === 0) delete state.rates[state.coin];
      }

      function handleRateInput(tierId, input) {
        const parsed = logic.parseRateInput(input.value);
        if (parsed === null) return;
        setRateOverride(tierId, parsed);
        renderRewards();
        scheduleSave();
      }

      function finalizeRateInput(tierId, input) {
        const parsed = logic.parseRateInput(input.value);
        if (parsed === null) deleteRateOverride(tierId);
        else setRateOverride(tierId, parsed);
        input.value = logic.formatRateForInput(logic.resolveRate(state.rates, state.coin, tierId));
        renderRewards();
        scheduleSave();
      }

      function resetRates() {
        delete state.rates[state.coin];
        renderRateTable();
        renderRewards();
        scheduleSave();
      }

      function onProfileInput() {
        state.profileCode = profileInput.value;
        scheduleSave();
      }

      async function onFetchProfile() {
        if (profileLoading) return;
        const session = ctx.session;
        if (!session || typeof session.fetchPublicProfile !== "function") {
          ui.setStatus(profileStatus, "Public profile lookup is unavailable in this context.", "error");
          return;
        }
        const raw = profileInput.value;
        const code =
          ctx.core && typeof ctx.core.parseProfileCodeInput === "function"
            ? ctx.core.parseProfileCodeInput(raw)
            : String(raw || "").trim() || null;
        if (!code) {
          ui.setStatus(
            profileStatus,
            "Enter a RollerCoin profile code or profile URL (e.g. rollercoin.com/p/ABC123/).",
            "error"
          );
          return;
        }
        profileLoading = true;
        profileBtn.disabled = true;
        ui.setStatus(profileStatus, "Loading public RollerCoin profile…", "info");
        try {
          const profile = await session.fetchPublicProfile(code);
          if (unmounted) return;
          profileInfo = profile;
          renderProfile();
          ui.setStatus(profileStatus, `Loaded public profile for ${profile.name || code}.`, "ok");
        } catch (error) {
          if (unmounted) return;
          profileInfo = null;
          profileCard.replaceChildren();
          ui.setStatus(profileStatus, String((error && error.message) || error || "Profile lookup failed."), "error");
        } finally {
          profileLoading = false;
          if (!unmounted) profileBtn.disabled = false;
        }
      }

      /* ------------------------------- Storage ---------------------------- */

      function snapshotState() {
        return JSON.parse(JSON.stringify(state));
      }

      function saveState() {
        if (unmounted) return;
        try {
          const maybe = ctx.api.storageSet({ [storageKey]: snapshotState() });
          if (maybe && typeof maybe.catch === "function") maybe.catch(() => {});
        } catch (_error) {
          /* storage may be unavailable */
        }
      }

      function scheduleSave() {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveTimer = null;
          saveState();
        }, 250);
      }

      async function loadState() {
        try {
          const stored = await ctx.api.storageGet(storageKey);
          if (unmounted) return;
          if (stored && stored[storageKey] !== undefined) {
            state = logic.normalizeStoredState(stored[storageKey]);
          }
        } catch (_error) {
          /* keep defaults */
        }
        if (!unmounted) renderAll();
      }

      renderAll();
      loadState();

      /* ------------------------------ Lifecycle --------------------------- */

      return {
        onActivate() {
          /* state stays live; no refresh needed */
        },
        onStorageChange(changes) {
          if (unmounted || !changes || !changes[storageKey]) return;
          const incoming = logic.normalizeStoredState(changes[storageKey].newValue);
          if (JSON.stringify(incoming) === JSON.stringify(state)) return;
          if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
          }
          state = incoming;
          renderAll();
        },
        unmount() {
          if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
            saveState();
          }
          unmounted = true;
          profileInfo = null;
        },
      };
    },
  });
})();
