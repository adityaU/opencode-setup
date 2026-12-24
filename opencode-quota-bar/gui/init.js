// Native Rune Quota Bar plugin — visual parity with opencode-quota-bar (TypeScript/SolidJS)
// Connects to the existing `opencode-quota-bar` server plugin RPC endpoint:
// Server.RpcAsync("opencode-quota-bar", "get")  ->  { snapshot: "<QuotaSnapshot JSON>" }

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const POLL_SECONDS = 120;
const RETRY_SECONDS = 5;
const ANCHOR_KEY = "quota-bar-trigger";
// Host-owned anchor at the right end of the session header (used by OpenCode's own header popovers).
const SESSION_HEADER_ANCHOR = "session-header-anchor";

// The theme's own status colors, so the bar matches the rest of the app
const HEALTH_GOOD = "status-success";
const HEALTH_WARN = "status-warning";
const HEALTH_LOW = "status-danger";

const PROVIDER_ICON_COLOR = {
    claude: ui.hex("#d97757"),
    chatgpt: ui.hex("#10a37f"),
    antigravity: ui.hex("#60a5fa"),
};

function getHealth(provider) {
    if (!provider || provider.status !== "ok" || provider.primaryPercentRemaining == null) return "muted";
    if (provider.primaryPercentRemaining >= 50) return "good";
    if (provider.primaryPercentRemaining >= 20) return "warn";
    return "low";
}

function getWindowHealth(pct) {
    if (pct >= 50) return "good";
    if (pct >= 20) return "warn";
    return "low";
}

function healthColor(health) {
    if (health === "good") return HEALTH_GOOD;
    if (health === "warn") return HEALTH_WARN;
    if (health === "low") return HEALTH_LOW;
    return "text-weaker";
}

function providerGlyph(id) {
    const iconName = id === "claude" ? "claude" : id === "chatgpt" ? "chatgpt" : "antigravity";
    const color = PROVIDER_ICON_COLOR[id] || PROVIDER_ICON_COLOR.antigravity;
    return ui.icon(iconName, { size: 12, color });
}

function formatResetCountdown(iso) {
    if (!iso) return "";
    const targetMs = Date.parse(iso);
    if (!Number.isFinite(targetMs)) return "";
    const diffMs = targetMs - Date.now();
    if (diffMs <= 0) return "resets soon";
    const totalMin = Math.ceil(diffMs / 60000);
    const days = Math.floor(totalMin / (60 * 24));
    const hours = Math.floor((totalMin % (60 * 24)) / 60);
    const mins = totalMin % 60;
    if (days > 0) return `resets in ${days}d ${hours}h`;
    if (hours > 0) return `resets in ${hours}h ${mins}m`;
    return `resets in ${mins}m`;
}

function formatUpdatedAgo(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 10) return "just now";
    if (sec < 60) return `${sec}s ago`;
    return `${Math.floor(sec / 60)}m ago`;
}

function extractSnapshot(res) {
    if (!res || !res.ok) return null;
    let body = res.json;
    if (!body && typeof res.text === "string" && res.text.length > 0) {
        try {
            body = JSON.parse(res.text);
        } catch (_err) {
            return null;
        }
    }
    if (!body || typeof body !== "object") return null;

    // OpenCode server RPC endpoints wrap results in `{ output: ... }` (or `{ data: { output: ... } }`).
    const payload =
        body.output && typeof body.output === "object"
            ? body.output
            : body.data && typeof body.data === "object" && body.data.output && typeof body.data.output === "object"
            ? body.data.output
            : body;

    if (typeof payload.snapshot === "string") {
        return JSON.parse(payload.snapshot);
    }
    if (payload.snapshot && typeof payload.snapshot === "object" && Array.isArray(payload.snapshot.providers)) {
        return payload.snapshot;
    }
    if (Array.isArray(payload.providers)) {
        return payload;
    }
    return null;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Popover = ctx.GetService("Popover");
    const Toast = ctx.GetService("Toast");
    const Theme = ctx.GetService("Theme");
    let Servers = null;
    try {
        Servers = ctx.GetService("Servers");
    } catch (_err) {
        Servers = null;
    }
    const changed = ctx.CreateSignal();

    let snapshot = null;
    let refreshing = false;
    let disposed = false;
    let inFlight = null;
    let themeV = 0;
    let popoverSeq = 0;
    let lastServerKey = Servers && typeof Servers.Current === "function" ? Servers.Current() : null;

    Theme.Changed.Connect(() => {
        themeV += 1;
        changed.Fire();
    });

    async function fetchQuota(force) {
        if (disposed || !Server.IsLive()) return false;
        if (inFlight) return inFlight;

        refreshing = true;
        changed.Fire();

        const run = (async () => {
            try {
                const res = await Server.RpcAsync("opencode-quota-bar", "get", { force: Boolean(force) });
                const parsed = extractSnapshot(res);
                if (parsed) {
                    snapshot = parsed;
                    return true;
                }
                if (res && !res.ok) {
                    console.warn(`[opencode-quota-bar] RPC failed: status=${res.status} error=${res.error || res.text || ""}`);
                } else {
                    console.warn("[opencode-quota-bar] RPC returned unexpected payload shape");
                }
                return false;
            } catch (err) {
                console.warn("[opencode-quota-bar] RPC exception:", err);
                return false;
            } finally {
                inFlight = null;
                refreshing = false;
                if (!disposed) changed.Fire();
            }
        })();

        inFlight = run;
        return run;
    }

    Server.Connected.Connect((up) => {
        if (up && !disposed) {
            task.spawn(() => fetchQuota(false));
        }
    });

    if (Servers && Servers.Changed) {
        Servers.Changed.Connect(() => {
            if (disposed) return;
            const currentKey = typeof Servers.Current === "function" ? Servers.Current() : null;
            if (currentKey !== lastServerKey) {
                lastServerKey = currentKey;
                task.spawn(() => fetchQuota(false));
            }
        });
    }

    const pollHandle = task.spawn(async () => {
        let ok = await fetchQuota(false);
        while (!disposed) {
            await task.wait(ok || snapshot ? POLL_SECONDS : RETRY_SECONDS);
            if (!disposed) ok = await fetchQuota(false);
        }
    });

    ctx.Disposing.Connect(() => {
        disposed = true;
        try {
            task.cancel(pollHandle);
        } catch (_err) {
            // Already settled
        }
    });

    function visibleProviders() {
        if (!snapshot || !Array.isArray(snapshot.providers)) return [];
        return snapshot.providers.filter((p) => p && p.status !== "unconfigured");
    }

    function worstHealth(providers) {
        let worst = "muted";
        for (const p of providers) {
            const h = getHealth(p);
            if (h === "low") return "low";
            if (h === "warn") worst = "warn";
            else if (h === "good" && worst === "muted") worst = "good";
        }
        return worst;
    }

    const Layout = ctx.GetService("Layout");
    const web = ctx.GetService("App").Platform === "web";
    const Dialog = ctx.GetService("Dialog");

    // The quota details: a popover under the session header, or a dialog on phones, where the
    // indicator sits in the title bar instead.
    function renderDetail(view, inDialog) {
            return view.Memo(
                inDialog ? "quota-dialog" : "quota-popover",
                `${changed.Version()}:${popoverSeq}:${refreshing ? 1 : 0}:${view.dark ? 1 : 0}:${themeV}`,
                () => {
                const providers = visibleProviders();
                const updatedAgo = snapshot ? formatUpdatedAgo(snapshot.updatedAtIso) : "";
                const isBusy = refreshing || Boolean(snapshot && snapshot.refreshing);

                const header = ui.row({ w: "full", align: "center", gap: 8, pb: 2 }, [
                    ui.text("AI Quotas & Usage", { size: 12.5, weight: "semibold", color: "text-strong" }),
                    ui.spacer(),
                    updatedAgo ? ui.text(updatedAgo, { size: 11, color: "text-weak" }) : null,
                    ui.row(
                        {
                            key: "quota-refresh-btn",
                            role: "button",
                            label: "Refresh AI Quotas",
                            h: 22,
                            px: 7,
                            gap: 4,
                            align: "center",
                            radius: 5,
                            border: "border-weak",
                            borderWidth: 1,
                            hover: "surface-hover",
                            press: "surface-press",
                            hoverTransition: "instant",
                            cursor: isBusy ? "default" : "pointer",
                            opacity: isBusy ? 0.55 : 1,
                            disabled: isBusy,
                            onPress: view.Handler(() => {
                                task.spawn(() => fetchQuota(true));
                            }),
                        },
                        [
                            ui.icon("refresh", { size: 11, color: "text-base" }),
                            ui.text(isBusy ? "Refreshing" : "Refresh", { size: 11, color: "text-base" }),
                        ]
                    ),
                ]);

                const cards = providers.map((p) => {
                    const cardChildren = [
                        ui.row({ w: "full", align: "center", gap: 6, mb: 7 }, [
                            ui.row({ gap: 6, align: "center" }, [
                                providerGlyph(p.id),
                                ui.text(p.name || p.shortName, { size: 12, weight: "semibold", color: "text-strong" }),
                            ]),
                            ui.spacer(),
                            p.plan
                                ? ui.box({ px: 6, py: 2, radius: 99, fill: "surface-2" }, [
                                      ui.text(p.plan, { size: 10, weight: "medium", color: "text-weak" }),
                                  ])
                                : null,
                        ]),
                    ];

                    const windows = Array.isArray(p.windows) ? p.windows : [];
                    if (p.status === "ok" && windows.length > 0) {
                        cardChildren.push(
                            ui.col(
                                { w: "full", gap: 7 },
                                windows.map((w) => {
                                    const rem = Math.max(0, Math.min(100, Math.round(Number(w.percentRemaining) || 0)));
                                    const col = healthColor(getWindowHealth(rem));
                                    const resetText = formatResetCountdown(w.resetTimeIso);
                                    return ui.col({ key: `qw-${p.id}-${w.id}`, w: "full", gap: 4 }, [
                                        ui.row({ w: "full", align: "center", gap: 6 }, [
                                            ui.text(w.label || w.id, { size: 11, color: "text-base", shrink: true }),
                                            ui.spacer(),
                                            w.detail ? ui.text(w.detail, { size: 10, color: "text-weak" }) : null,
                                            ui.text(`${rem}% left`, { size: 11, weight: "medium", color: col, tabular: true }),
                                            resetText ? ui.text(`· ${resetText}`, { size: 10, color: "text-weak" }) : null,
                                        ]),
                                        ui.row({ w: "full", h: 5, radius: 99, clip: true, fill: "surface-3" }, [
                                            rem > 0 ? ui.box({ grow: rem, minW: 0, h: 5, radius: 99, fill: col }) : null,
                                            rem < 100 ? ui.box({ grow: 100 - rem, minW: 0, h: 5 }) : null,
                                        ]),
                                    ]);
                                })
                            )
                        );
                    } else {
                        cardChildren.push(
                            ui.text(
                                p.status === "loading" ? "Checking quota..." : p.error || "No quota data available.",
                                { size: 11, color: "text-weak", wrap: true }
                            )
                        );
                    }

                    if (p.account || p.source) {
                        cardChildren.push(
                            ui.row({ w: "full", mt: 6, gap: 6, align: "center" }, [
                                ui.text(p.account || "", { size: 10, color: "text-weaker", truncate: true, shrink: true }),
                                ui.spacer(),
                                ui.text(p.source || "", { size: 10, color: "text-weaker" }),
                            ])
                        );
                    }

                    return ui.frame(
                        {
                            key: `qp-${p.id}`,
                            w: "full",
                            px: 10,
                            py: 9,
                            radius: 8,
                            fill: "bg-base",
                            border: "border-weak",
                            borderWidth: 1,
                        },
                        [ui.col({ w: "full" }, cardChildren)]
                    );
                });

                return ui.col(
                    {
                        key: "quota-detail-popover",
                        role: "group",
                        label: "AI Provider Quotas",
                        gap: 10,
                        // The dialog draws its own frame, but no padding inside it
                        ...(inDialog
                            ? { w: "full", pad: 16 }
                            : { w: 332, pad: 12, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, shadow: "floating" }),
                    },
                    [
                        header,
                        ui.divider(),
                        ui.col({ w: "full", gap: 8 }, cards),
                    ]
                );
            });
    }

    ctx.AddPopover({
        id: "quota-detail",
        title: "AI Provider Quotas",
        width: 332,
        render: (view) => renderDetail(view, false),
    });

    ctx.AddDialog({
        id: "quota-detail-dialog",
        title: "AI Provider Quotas",
        render: (view) => renderDetail(view, true),
    });

    // Phones show no session header, so the indicator goes in the title bar: one gauge in the
    // worst provider's health color, opening the details as a dialog. Web only, and only while the
    // window is narrow: any `titlebar.end` slot, even an empty one, makes the wide layout with side
    // tabs keep a title bar row of its own above the content.
    const titleSlot = {
        id: "quota-title",
        at: "titlebar.end",
        render(view) {
            if (!Layout.Narrow()) return null;
            return view.Memo("quota-title", `${changed.Version()}:${view.dark ? 1 : 0}:${themeV}`, () => {
                const providers = visibleProviders();
                if (providers.length === 0) return null;
                return ui.row(
                    {
                        key: "quota-title-trigger",
                        role: "button",
                        label: "AI Quotas",
                        h: 28,
                        w: 32,
                        radius: 6,
                        align: "center",
                        justify: "center",
                        press: "surface-press",
                        onPress: view.Handler(() => Dialog.Open("quota-detail-dialog")),
                    },
                    [ui.icon("gauge", { size: 18, color: healthColor(worstHealth(providers)) })]
                );
            });
        },
    };
    let titleItem = null;
    function syncTitleItem() {
        const narrow = Layout.Narrow();
        if (narrow && !titleItem) {
            titleItem = ctx.AddSlot(titleSlot);
        } else if (!narrow && titleItem) {
            titleItem.Withdraw();
            titleItem = null;
        }
    }
    if (web) {
        syncTitleItem();
        // Layout has no change signal; the overlay renders again whenever the window resizes
        ctx.AddSlot({
            id: "quota-title-watch",
            at: "window.overlay",
            render() {
                syncTitleItem();
                return null;
            },
        });
    }

    ctx.AddSlot({
        id: "quota-bar",
        at: "session.header",
        order: 11,
        render(view, props) {
            const isCompact = Boolean(props && props.compact);
            const isOpen = Popover.IsOpen("quota-detail");
            const triggerKey = props && props.sessionId ? `${ANCHOR_KEY}-${props.sessionId}` : ANCHOR_KEY;
            const scope = props && props.sessionId ? `quota-slot:${props.sessionId}` : "quota-slot";
            return view.Memo(
                scope,
                `${changed.Version()}:${isCompact ? 1 : 0}:${isOpen ? 1 : 0}:${view.dark ? 1 : 0}:${themeV}`,
                () => {
                const providers = visibleProviders();
                if (providers.length === 0) return null;

                const tooltip = providers
                    .map((p) => {
                        if (p.status === "ok" && p.primaryPercentRemaining != null) {
                            return `${p.name}: ${Math.round(p.primaryPercentRemaining)}% left`;
                        }
                        if (p.status === "loading") return `${p.name}: loading...`;
                        return `${p.name}: unavailable`;
                    })
                    .join(" · ");

                let inner;
                if (isCompact) {
                    const wh = worstHealth(providers);
                    inner = [
                        ui.box({ w: 6, h: 6, radius: 3, fill: healthColor(wh) }),
                        ui.text("Quota", { size: 11.5, color: "text-muted" }),
                    ];
                } else {
                    inner = [];
                    for (let i = 0; i < providers.length; i++) {
                        const p = providers[i];
                        if (i > 0) {
                            inner.push(ui.text("·", { key: `qsep-${i}`, size: 10, color: "text-weaker", opacity: 0.45 }));
                        }
                        const h = getHealth(p);
                        const labelText =
                            p.status === "ok" && p.primaryPercentRemaining != null
                                ? `${Math.round(p.primaryPercentRemaining)}%`
                                : p.status === "loading"
                                ? "…"
                                : "—";
                        inner.push(
                            ui.row({ key: `qb-${p.id}`, gap: 4, align: "center" }, [
                                providerGlyph(p.id),
                                ui.text(labelText, {
                                    size: 11.5,
                                    weight: "medium",
                                    color: healthColor(h),
                                    tabular: true,
                                    tracking: -0.01,
                                }),
                            ])
                        );
                    }
                }

                return ui.row(
                    {
                        key: triggerKey,
                        role: "button",
                        label: "AI Quotas",
                        h: 26,
                        px: isCompact ? 6 : 8,
                        gap: isCompact ? 4 : 6,
                        radius: 6,
                        align: "center",
                        fill: isOpen ? "surface-press" : undefined,
                        hover: isOpen ? undefined : "surface-hover",
                        press: "surface-press",
                        hoverTransition: "instant",
                        cursor: "pointer",
                        help: tooltip,
                        menuTrigger: true,
                        onPress: view.Handler(() => {
                            popoverSeq += 1;
                            Popover.Toggle({
                                id: "quota-detail",
                                anchorKey: SESSION_HEADER_ANCHOR,
                                triggerKey: triggerKey,
                                side: "bottom",
                                align: "end",
                                gap: 8,
                            });
                        }),
                    },
                    inner
                );
            });
        },
    });

    ctx.AddCommand({
        id: "refresh",
        title: "Refresh AI Quotas (Claude, ChatGPT, Antigravity)",
        run() {
            const toast = Toast.Show({ title: "Refreshing AI quotas...", variant: "loading" });
            task.spawn(async () => {
                const ok = await fetchQuota(true);
                toast.Update(
                    ok
                        ? { title: "AI quotas refreshed", variant: "success", duration: 2 }
                        : { title: "Failed to refresh AI quotas", variant: "error", duration: 4 }
                );
            });
        },
    });
});
