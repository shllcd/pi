import { isAbsolute, relative, resolve, sep } from "node:path";

import type { Usage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ContextPressure } from "@shllcd/pi-compaction/src/api.ts";

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

interface SessionStats {
  key: string;
  usageTotals: UsageTotals;
  latestCacheHitRate: number | undefined;
  contextUsage: ContextUsage | undefined;
}

export interface StatusFooterOptions {
  home: string | undefined;
  experimental: boolean;
  autoCompactEnabled: () => boolean;
  contextPressure: () => ContextPressure;
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" || (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function addUsageToTotals(totals: UsageTotals, usage: Usage): void {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.cost += usage.cost.total;
}

function billingLabel(ctx: ExtensionContext): string | undefined {
  const model = ctx.model;
  if (!model) return undefined;
  if (model.provider === "kimi-coding") return "(sub)";
  if (ctx.modelRegistry.isUsingOAuth(model)) {
    const provider = ctx.modelRegistry.getProvider(model.provider);
    const oauth = provider?.auth.oauth;
    if (oauth?.isSubscription === true) return "(sub)";
  }
  return undefined;
}

export function createStatusFooter(
  ctx: ExtensionContext,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  options: StatusFooterOptions,
): Component & { invalidate(): void } {
  let cachedStats: SessionStats | undefined;

  const sessionStats = (): SessionStats => {
    const sessionManager = ctx.sessionManager;
    const model = ctx.model;
    const key = `${sessionManager.getSessionId()}:${sessionManager.getLeafId() ?? ""}:${model?.provider ?? ""}/${model?.id ?? ""}`;
    if (cachedStats?.key === key) return cachedStats;
    const usageTotals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    let latestCacheHitRate: number | undefined;
    for (const entry of sessionManager.getEntries()) {
      if (entry.type === "usage") {
        addUsageToTotals(usageTotals, entry.usage);
      } else if (entry.type === "message" && entry.message.role === "assistant") {
        addUsageToTotals(usageTotals, entry.message.usage);
        const latestPromptTokens = entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
        latestCacheHitRate = latestPromptTokens > 0 ? (entry.message.usage.cacheRead / latestPromptTokens) * 100 : undefined;
      } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
        addUsageToTotals(usageTotals, entry.message.usage);
      } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
        addUsageToTotals(usageTotals, entry.usage);
      }
    }
    cachedStats = {
      key,
      usageTotals,
      latestCacheHitRate,
      contextUsage: ctx.getContextUsage(),
    };
    return cachedStats;
  };

  return {
    invalidate() {
      cachedStats = undefined;
    },
    render(width: number): readonly string[] {
      const stats = sessionStats();
      const model = ctx.model;
      const contextWindow = stats.contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
      const contextPercentValue = stats.contextUsage?.percent ?? 0;
      const contextPercent = stats.contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";
      const dim = (text: string) => theme.fg("dim", text);
      const statsParts: string[] = [];
      if (stats.usageTotals.input) statsParts.push(dim(`↑${formatTokens(stats.usageTotals.input)}`));
      if (stats.usageTotals.output) statsParts.push(dim(`↓${formatTokens(stats.usageTotals.output)}`));
      if (stats.usageTotals.cacheRead) statsParts.push(dim(`R${formatTokens(stats.usageTotals.cacheRead)}`));
      if (stats.usageTotals.cacheWrite) statsParts.push(dim(`W${formatTokens(stats.usageTotals.cacheWrite)}`));
      if ((stats.usageTotals.cacheRead > 0 || stats.usageTotals.cacheWrite > 0) && stats.latestCacheHitRate !== undefined) {
        statsParts.push(dim(`CH${stats.latestCacheHitRate.toFixed(1)}%`));
      }
      const billing = billingLabel(ctx);
      if (stats.usageTotals.cost || billing) statsParts.push(dim(`$${stats.usageTotals.cost.toFixed(3)}`));
      if (billing) statsParts.push(dim(billing));
      const autoIndicator = options.autoCompactEnabled() ? " (auto)" : "";
      const contextPercentDisplay =
        contextPercent === "?"
          ? `?/${formatTokens(contextWindow)}${autoIndicator}`
          : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
      const pressure = options.contextPressure();
      const contextSeverity =
        pressure === "error" || contextPercentValue > 90 ? "error" : pressure === "warning" || contextPercentValue > 70 ? "warning" : "dim";
      statsParts.push(theme.fg(contextSeverity, contextPercentDisplay));
      const tailParts: string[] = [];
      if (options.experimental) tailParts.push(`${theme.fg("dim", "•")} ${theme.bold(theme.fg("warning", "xp"))}`);

      const baseStatsLeft = [...statsParts, ...tailParts].join(" ");
      const extensionStatuses = Array.from(footerData.getExtensionStatuses().entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, text]) => sanitizeStatusText(text))
        .filter((text) => text !== "");
      const statusParts = extensionStatuses.map((text) => theme.fg("dim", text));
      const withStatuses = [...statsParts, ...statusParts, ...tailParts].join(" ");
      const inlineStatuses = statusParts.length === 0 || visibleWidth(withStatuses) <= width;
      let statsLeft = inlineStatuses && statusParts.length > 0 ? withStatuses : baseStatsLeft;
      if (visibleWidth(statsLeft) > width) statsLeft = truncateToWidth(statsLeft, width, "...");

      let statsLeftWidth = visibleWidth(statsLeft);
      const minPadding = 2;
      const modelName = model?.id || "no-model";
      let rightSideWithoutProvider = modelName;
      if (model?.reasoning) {
        const thinkingLevel = ctx.thinkingLevel || "off";
        rightSideWithoutProvider = thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
      }
      let rightSide = rightSideWithoutProvider;
      if (footerData.getAvailableProviderCount() > 1 && model) {
        rightSide = `(${model.provider}) ${rightSideWithoutProvider}`;
        if (statsLeftWidth + minPadding + visibleWidth(rightSide) > width) rightSide = rightSideWithoutProvider;
      }
      const rightSideWidth = visibleWidth(rightSide);
      const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;
      let statsLine: string;
      if (totalNeeded <= width) {
        const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
        statsLine = statsLeft + padding + rightSide;
      } else {
        const availableForRight = width - statsLeftWidth - minPadding;
        if (availableForRight > 0) {
          const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
          const truncatedRightWidth = visibleWidth(truncatedRight);
          const padding = " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth));
          statsLine = statsLeft + padding + truncatedRight;
        } else {
          statsLine = statsLeft;
        }
      }

      const remainder = statsLine.slice(statsLeft.length);
      const dimRemainder = theme.fg("dim", remainder);
      let pwd = formatCwdForFooter(ctx.sessionManager.getCwd(), options.home);
      const branch = footerData.getGitBranch();
      if (branch) pwd = `${pwd} (${branch})`;
      const sessionName = ctx.sessionManager.getSessionName();
      if (sessionName) pwd = `${pwd} • ${sessionName}`;
      const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
      const lines = [pwdLine, statsLeft + dimRemainder];
      if (extensionStatuses.length > 0 && !inlineStatuses) {
        lines.push(truncateToWidth(extensionStatuses.join(" "), width, theme.fg("dim", "...")));
      }
      return lines;
    },
  };
}
