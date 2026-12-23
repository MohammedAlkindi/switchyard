/** Behaviour shared by every page: copy buttons, tabs, the menu, the table of contents. No dependencies. */
const live = (message) => {
    const status = document.getElementById("live");
    if (status)
        status.textContent = message;
};
/** The text of an element without the parts marked `no-copy` (the `$` prompt). */
function copyableText(source) {
    const clone = source.cloneNode(true);
    clone.querySelectorAll(".no-copy").forEach((node) => node.remove());
    return (clone.textContent ?? "").replace(/^\n+/, "").replace(/\s+$/, "");
}
export async function copyFrom(button, source) {
    const label = button.dataset.label ?? button.textContent ?? "Copy";
    button.dataset.label = label;
    try {
        await navigator.clipboard.writeText(copyableText(source));
        button.textContent = "Copied";
        live("Copied to clipboard.");
    }
    catch {
        const range = document.createRange();
        range.selectNodeContents(source);
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        button.textContent = "Press Ctrl+C";
        live("Copy did not work. The text is selected: press Ctrl+C.");
    }
    setTimeout(() => (button.textContent = label), 1800);
}
document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy]");
    if (!button)
        return;
    const source = document.getElementById(button.dataset.copy ?? "");
    if (source)
        void copyFrom(button, source);
});
// Tabs: one Tab stop per tab list; Left, Right, Home and End move between tabs (WAI-ARIA tabs pattern).
for (const list of document.querySelectorAll('[role="tablist"]')) {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    const select = (tab, focus) => {
        for (const t of tabs) {
            const on = t === tab;
            t.setAttribute("aria-selected", String(on));
            t.tabIndex = on ? 0 : -1;
            const panel = document.getElementById(t.getAttribute("aria-controls") ?? "");
            if (panel)
                panel.hidden = !on;
        }
        if (focus)
            tab.focus();
    };
    list.addEventListener("click", (event) => {
        const tab = event.target.closest('[role="tab"]');
        if (tab)
            select(tab, false);
    });
    list.addEventListener("keydown", (event) => {
        const i = tabs.indexOf(document.activeElement);
        if (i < 0)
            return;
        const next = {
            ArrowRight: i + 1,
            ArrowLeft: i - 1,
            Home: 0,
            End: tabs.length - 1,
        }[event.key];
        if (next === undefined)
            return;
        event.preventDefault();
        const tab = tabs[(next + tabs.length) % tabs.length];
        if (tab)
            select(tab, true);
    });
}
// Escape closes an open menu and returns focus to its button.
document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape")
        return;
    const open = document.querySelector("details[data-menu][open]");
    if (!open)
        return;
    open.open = false;
    open.querySelector("summary")?.focus();
});
// A tap or click outside the header menu closes it.
document.addEventListener("click", (event) => {
    const menu = document.querySelector(".nav-mobile[open]");
    if (menu && !menu.contains(event.target))
        menu.open = false;
});
// Sections that moved to their own pages, so old links still arrive.
const MOVED = {
    "collision-engine": "/fleet",
    "fleet-cli": "/fleet",
    configuration: "/fleet",
    "mcp-server": "/fleet",
    contextbill: "/contextbill",
    "contextbill-limits": "/contextbill",
    agenthq: "/agenthq",
};
const moved = MOVED[location.hash.slice(1)];
if (moved && /\/docs(\.html)?$/.test(location.pathname))
    location.replace(moved + location.hash);
// "On this page": mark the section being read.
const toc = [...document.querySelectorAll('.toc a[href^="#"]')];
if (toc.length && "IntersectionObserver" in window) {
    const links = new Map(toc.map((a) => [a.getAttribute("href")?.slice(1) ?? "", a]));
    const mark = (id) => {
        for (const a of toc)
            a.removeAttribute("aria-current");
        links.get(id)?.setAttribute("aria-current", "true");
    };
    const seen = new Set();
    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (entry.isIntersecting)
                seen.add(entry.target.id);
            else
                seen.delete(entry.target.id);
        }
        const first = [...links.keys()].find((id) => seen.has(id));
        if (first)
            mark(first);
    }, { rootMargin: "-72px 0px -65% 0px" });
    for (const id of links.keys()) {
        const heading = document.getElementById(id);
        if (heading)
            observer.observe(heading);
    }
}
