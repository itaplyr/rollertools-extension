/*
 * Rollertools hub — Sidebar tab controller (reorder/hide RollerCoin menu items).
 */
(function () {
  "use strict";

  function createSidebarTab(ctx) {
    const ui = globalThis.RollertoolsUI;
    const contentApi = ctx.contentApi;
    const $ = (id) => ui.$(root, id);
    const h = ui.h;
    const setText = ui.setText;
    const setStatus = ui.setStatus;
    let root = ctx.root;
    let unmounted = false;
    let sidebarDragKey = null;

      /* ------------------------------ Sidebar ------------------------------- */

      function sidebarKeysFromDom(items) {
        return items.map((item) => item.key);
      }

      async function persistSidebarOrder(moveKey, targetKey, placeAfter) {
        if (!contentApi) return;
        const items = contentApi.getSidebarItems();
        const keys = sidebarKeysFromDom(items).filter((key) => key !== moveKey);
        let index = keys.indexOf(targetKey);
        if (index === -1) {
          keys.push(moveKey);
        } else {
          if (placeAfter) index += 1;
          keys.splice(index, 0, moveKey);
        }
        await contentApi.setSidebarOrder(keys);
        renderSidebar();
        setStatus($("rt-sidebar-status"), "Layout saved and applied to the RollerCoin sidebar.", "ok");
      }

      async function moveSidebarItem(key, direction) {
        if (!contentApi) return;
        const items = contentApi.getSidebarItems();
        const keys = sidebarKeysFromDom(items);
        const index = keys.indexOf(key);
        const target = index + direction;
        if (index === -1 || target < 0 || target >= keys.length) return;
        [keys[index], keys[target]] = [keys[target], keys[index]];
        await contentApi.setSidebarOrder(keys);
        renderSidebar();
        setStatus($("rt-sidebar-status"), "Layout saved and applied to the RollerCoin sidebar.", "ok");
      }

      function clearDragClasses() {
        if (!root) return;
        for (const el of root.querySelectorAll(".rt-sidebar-item")) {
          el.classList.remove("is-dragging", "drag-over-top", "drag-over-bottom");
        }
      }

      function startPointerDrag(event, key, li, list) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        const target = event.target;
        if (target && target.closest && target.closest("input, button, label, select, textarea, a")) return;
        if (event.pointerType === "touch" && !(target && target.closest && target.closest(".rt-sidebar-handle"))) return;
        event.preventDefault();
        sidebarDragKey = key;
        li.classList.add("is-dragging");
        let targetLi = null;
        let dropAfter = false;

        const clearOver = () => {
          if (!root) return;
          for (const other of root.querySelectorAll(".rt-sidebar-item")) {
            other.classList.remove("drag-over-top", "drag-over-bottom");
          }
        };

        const onMove = (ev) => {
          if (!root) return;
          const under = document.elementFromPoint(ev.clientX, ev.clientY);
          const over = under && under.closest ? under.closest(".rt-sidebar-item") : null;
          if (!over || over === li || !list.contains(over)) {
            targetLi = null;
            clearOver();
            return;
          }
          const rect = over.getBoundingClientRect();
          dropAfter = ev.clientY > rect.top + rect.height / 2;
          targetLi = over;
          for (const other of list.querySelectorAll(".rt-sidebar-item")) {
            if (other !== over) other.classList.remove("drag-over-top", "drag-over-bottom");
          }
          over.classList.toggle("drag-over-top", !dropAfter);
          over.classList.toggle("drag-over-bottom", dropAfter);
        };

        const cleanup = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          try {
            li.releasePointerCapture?.(event.pointerId);
          } catch (_error) {
            /* ignore */
          }
          sidebarDragKey = null;
          clearDragClasses();
        };

        const onUp = async (ev) => {
          ev.preventDefault?.();
          const dropTarget = targetLi;
          const after = dropAfter;
          cleanup();
          if (!dropTarget || dropTarget === li) return;
          const targetKey = dropTarget.getAttribute("data-key");
          if (!targetKey || targetKey === key) return;
          await persistSidebarOrder(key, targetKey, after);
          setStatus($("rt-sidebar-status"), "Layout saved and applied to the RollerCoin sidebar.", "ok");
        };

        const onCancel = () => cleanup();
        try {
          li.setPointerCapture?.(event.pointerId);
        } catch (_error) {
          /* ignore */
        }
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
      }

      function renderSidebar() {
        if (!root) return;
        const list = $("rt-sidebar-list");
        const empty = $("rt-sidebar-empty");
        if (!list) return;
        let items = [];
        if (contentApi) {
          try {
            items = contentApi.getSidebarItems();
          } catch (_error) {
            items = [];
          }
        }
        const hiddenCount = items.filter((item) => item.hidden).length;
        setText($("rt-sidebar-pill"), items.length ? `${items.length} items · ${hiddenCount} hidden` : "No items");
        if (empty) empty.hidden = items.length > 0;
        list.textContent = "";
        if (items.length === 0) return;

        items.forEach((item, index) => {
          const li = h("li", {
            class: `rt-sidebar-item${item.hidden ? " is-hidden" : ""}${item.isRollertools ? " is-rollertools" : ""}`,
            "data-key": item.key,
          });

          const handle = h("span", { class: "rt-sidebar-handle", "aria-hidden": "true", title: "Drag to reorder", text: "⋮⋮" });

          const iconWrap = h("span", { class: "rt-sidebar-icon" });
          const iconSrc = item.icon && (item.icon.startsWith("http") || item.icon.includes("://") || item.icon.startsWith("/")) ? item.icon : "";
          if (iconSrc) {
            const img = h("img", { src: iconSrc, alt: "" });
            img.addEventListener("error", () => img.remove(), { once: true });
            iconWrap.appendChild(img);
          }

          const label = h("span", { class: "rt-sidebar-label" });
          label.append(document.createTextNode(item.label));
          if (item.isRollertools) label.appendChild(h("small", { text: "always visible" }));

          const controls = h("span", { class: "rt-sidebar-controls" });
          const toggle = h("input", { type: "checkbox", checked: !item.hidden, disabled: item.isRollertools, "aria-label": `Show ${item.label}` });
          toggle.addEventListener("change", async () => {
            if (!contentApi) return;
            await contentApi.setSidebarItemHidden(item.key, !toggle.checked);
            renderSidebar();
            setStatus($("rt-sidebar-status"), `${item.label} ${toggle.checked ? "shown" : "hidden"}.`, "ok");
          });
          const toggleLabel = h("label", { class: "rt-check", title: item.isRollertools ? "Rollertools is always visible" : `Show or hide ${item.label}` }, toggle, "Show");

          const up = h("button", { type: "button", class: "rt-icon-btn", title: `Move ${item.label} up`, "aria-label": `Move ${item.label} up`, text: "↑" });
          up.disabled = index === 0;
          up.addEventListener("click", () => moveSidebarItem(item.key, -1));
          const down = h("button", { type: "button", class: "rt-icon-btn", title: `Move ${item.label} down`, "aria-label": `Move ${item.label} down`, text: "↓" });
          down.disabled = index === items.length - 1;
          down.addEventListener("click", () => moveSidebarItem(item.key, 1));
          controls.append(toggleLabel, up, down);

          li.addEventListener("pointerdown", (event) => {
            startPointerDrag(event, item.key, li, list);
          });

          li.append(handle, iconWrap, label, controls);
          list.appendChild(li);
        });
      }

    function bind() {
      const sidebarReset = $("rt-sidebar-reset");
      if (sidebarReset) {
        sidebarReset.addEventListener("click", async () => {
          if (!contentApi) return;
          await contentApi.resetSidebar();
          renderSidebar();
          setStatus($("rt-sidebar-status"), "Sidebar layout reset to RollerCoin defaults.", "ok");
        });
      }
      const sidebarRefresh = $("rt-sidebar-refresh");
      if (sidebarRefresh) {
        sidebarRefresh.addEventListener("click", () => {
          if (contentApi) contentApi.refreshSidebar();
          renderSidebar();
          setStatus($("rt-sidebar-status"), "Sidebar list reloaded from the page.", "info");
        });
      }
    }

    function unmount() {
      unmounted = true;
    }

    return {
      bind,
      render: renderSidebar,
      onActivate: renderSidebar,
      unmount,
    };
  }

  globalThis.RollertoolsBuiltinTabs = globalThis.RollertoolsBuiltinTabs || {};
  globalThis.RollertoolsBuiltinTabs.sidebar = createSidebarTab;
})();
