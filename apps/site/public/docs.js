/**
 * Documentation portal interactive controller
 * Handles search filtering, active heading observation, and clipboard copying.
 */
export async function copyText(text, button) {
    try {
        await navigator.clipboard.writeText(text);
        const originalText = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => {
            button.textContent = originalText;
        }, 2000);
        const status = document.getElementById("copy-status");
        if (status)
            status.textContent = "Copied to clipboard.";
    }
    catch {
        button.textContent = "Failed to copy";
    }
}
// Global click delegation for copy buttons and anchor navigation
document.addEventListener("click", (event) => {
    const target = event.target;
    const copyBtn = target.closest("[data-copy-target]");
    if (copyBtn) {
        const targetId = copyBtn.dataset.copyTarget;
        if (targetId) {
            const codeElement = document.getElementById(targetId);
            if (codeElement) {
                void copyText(codeElement.textContent || "", copyBtn);
            }
        }
        return;
    }
    // Handle direct code block copy
    const snippetCopyBtn = target.closest(".code-copy-btn");
    if (snippetCopyBtn) {
        const block = snippetCopyBtn.closest(".code-block");
        const pre = block?.querySelector("pre");
        if (pre) {
            void copyText(pre.textContent || "", snippetCopyBtn);
        }
    }
});
// Sections that moved to their own pages, so old links still arrive.
const MOVED = {
    "collision-engine": "fleet.html",
    "fleet-cli": "fleet.html",
    configuration: "fleet.html",
    "mcp-server": "fleet.html",
    contextbill: "contextbill.html",
    "contextbill-limits": "contextbill.html",
    agenthq: "agenthq.html",
};
const moved = MOVED[location.hash.slice(1)];
if (moved && /\/docs(\.html)?$/.test(location.pathname))
    location.replace(moved + location.hash);
// Scroll spy for active sidebar link
if ("IntersectionObserver" in window) {
    const headings = document.querySelectorAll(".docs-section h2[id], .docs-section h3[id]");
    const navLinks = new Map();
    document.querySelectorAll(".docs-nav-link").forEach((link) => {
        const href = link.getAttribute("href");
        if (href?.startsWith("#")) {
            navLinks.set(href.slice(1), link);
        }
    });
    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (entry.isIntersecting) {
                const id = entry.target.id;
                navLinks.forEach((link) => link.classList.remove("active"));
                const activeLink = navLinks.get(id);
                if (activeLink) {
                    activeLink.classList.add("active");
                }
                break;
            }
        }
    }, { rootMargin: "0px 0px -70% 0px", threshold: 0.1 });
    headings.forEach((heading) => observer.observe(heading));
}
