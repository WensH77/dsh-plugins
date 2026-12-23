// dsh-plugin-git-watch — 浏览器端。
//
// 入口不在右侧栏：会话标题栏右侧工具区最左边（内置工具之前）放一个分支/fork 图标按钮；
// 点击后在按钮下方打开一个锚定浮层（注册在 shell.overlay）。浮层显示当前会话工作区的
// 监控配置与最近一次探测状态，可切换分支、选择「只探测 / 自动 pull / 自动 pull --rebase」、
// 立即检查或停止监控。
window.__ModuleLoader__.load({
	id: "dsh-plugin-git-watch",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const { useCallback, useEffect, useRef, useState } = react;
		const h = react.createElement;

		const ID = "dsh-plugin-git-watch";
		const NS = "gitWatch";
		const STATE_URL = "/git-watch/state";
		const WATCH_URL = "/git-watch/watch";
		const CHECK_URL = "/git-watch/check";
		const CLEAR_URL = "/git-watch/clear";

		// ── styles（注入一次，HMR 重载原地更新） ──────────────────────────────
		const css = [
			".gw-wrap{display:inline-flex;align-items:center}",
			".gw-headBtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}",
			".gw-headBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
			".gw-headBtn[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
			".gw-headBtn:disabled{opacity:.4;cursor:default}",
			".gw-headBtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
			".gw-headBtn svg{width:16px;height:16px}",
			".gw-pop{position:fixed;display:flex;flex-direction:column;min-width:0;overflow:hidden;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);box-shadow:var(--dsw-shadow-lv3);color:var(--dsw-alias-label-primary);font-size:13px;outline:none;z-index:1200}",
			".gw-head{display:flex;align-items:center;gap:8px;padding:10px 12px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none;min-width:0}",
			".gw-headIcon{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary)}",
			".gw-headTitle{flex:none;font-weight:600;font-size:13px;letter-spacing:.01em}",
			".gw-repo{flex:1;min-width:0;font-family:var(--ds-font-family-code, ui-monospace, Menlo, monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}",
			".gw-x{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}",
			".gw-x:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
			".gw-x:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
			".gw-body{flex:1;min-height:0;overflow:auto;padding:10px 12px 12px;display:flex;flex-direction:column;gap:10px}",
			".gw-status{margin:0;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);display:flex;flex-direction:column;gap:5px;min-width:0}",
			".gw-statusLine{display:flex;align-items:flex-start;gap:7px;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary);word-break:break-word}",
			".gw-dot{flex:none;width:7px;height:7px;border-radius:50%;margin-top:5.5px;background:var(--dsw-alias-state-idle-primary)}",
			".gw-status[data-tone=ok] .gw-dot{background:var(--dsw-alias-state-success-primary)}",
			".gw-status[data-tone=warn] .gw-dot{background:var(--dsw-alias-state-warn-primary)}",
			".gw-status[data-tone=error] .gw-dot{background:var(--dsw-alias-state-error-primary)}",
			".gw-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);word-break:break-word}",
			".gw-detail{margin:2px 0 0;padding:6px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font:11px/1.55 var(--ds-font-family-code, ui-monospace, Menlo, monospace);color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:96px;overflow:auto}",
			".gw-commits{display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;min-width:0}",
			".gw-commitsTitle{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-weight:600}",
			".gw-commit{display:flex;align-items:baseline;gap:6px;min-width:0;font-size:12px;line-height:17px}",
			".gw-hash{flex:none;font-family:var(--ds-font-family-code, ui-monospace, Menlo, monospace);font-size:11px;color:var(--dsw-alias-state-business-primary)}",
			".gw-subject{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".gw-author{flex:none;max-width:6em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:11px}",
			".gw-moreCommits{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
			".gw-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}",
			".gw-btn{flex:none;padding:3px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".gw-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
			".gw-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
			".gw-btn:disabled{opacity:.5;cursor:default}",
			".gw-btn[data-variant=primary]{background:var(--dsw-alias-state-business-tertiary);border-color:transparent;color:var(--dsw-alias-label-primary)}",
			".gw-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}",
			".gw-btn[data-variant=danger]{color:var(--dsw-alias-state-error-primary)}",
			".gw-form{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;min-width:0}",
			".gw-label{display:flex;flex-direction:column;gap:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);min-width:0}",
			".gw-select{width:100%;box-sizing:border-box;padding:5px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px}",
			".gw-select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
			".gw-help{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
			".gw-empty{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".gw-error{margin:0;padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:17px;word-break:break-word}",
			".gw-state{padding:12px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".gw-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}"
		];
		const tagId = "dsh-plugin-git-watch/git-watch.css";
		if (typeof document !== "undefined") {
			const existing = document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]");
			const tag = existing || document.createElement("style");
			tag.dataset.pluginCss = tagId;
			tag.textContent = css.join("");
			if (existing === null) document.head.appendChild(tag);
		}

		// ── 文案 ──────────────────────────────────────────────────────────────
		const zh = {
			"title": "分支监控",
			"header.hint": "分支监控：指定要探测的分支与自动拉取方式",
			"close": "关闭",
			"loading": "加载中…",
			"noSession": "没有选中会话，无法确定工作区。",
			"staleSession": "找不到这个会话（可能已结束，或来自上一次 dsh 进程），无法确定工作区。",
			"resync": "刷新状态",
			"repo.notGit": "这个工作区不是 Git 仓库：",
			"repo.noBranches": "仓库里还没有本地分支。",
			"currentBranch": "当前分支",
			"detached": "游离 HEAD",
			"dirty": "有未提交改动",
			"clean": "工作区干净",
			"setup.title": "监控设置",
			"setup.branch": "监控分支",
			"setup.mode": "有新提交时",
			"setup.start": "开始监控",
			"setup.save": "保存设置",
			"setup.saving": "保存中…",
			"setup.starting": "正在开始…",
			"setup.stopping": "正在停止…",
			"setup.stop": "停止监控",
			"setup.noUpstream": "这个分支还没有本地记录的上游；开始监控时会在远端查找同名分支。",
			"setup.branchMissing": "已保存的监控分支 {branch} 现在不在仓库里，请重新选择后保存。",
			"setup.disabledBranch": "未记录上游",
			"setup.upstream": "上游 {upstream}",
			"mode.notify": "只探测",
			"mode.pull": "自动 pull",
			"mode.rebase": "自动 pull --rebase",
			"mode.notify.help": "只探测并显示新提交，不修改本地代码。",
			"mode.pull.help": "发现新提交时，在当前分支上自动执行 git pull。仅当当前分支就是被监控分支、没有未提交改动，且当前工作区没有运行中的任务时执行（有任务时会等它结束）。",
			"mode.rebase.help": "发现新提交时，在当前分支上自动执行 git pull --rebase。仅当当前分支就是被监控分支、没有未提交改动，且当前工作区没有运行中的任务时执行（有任务时会等它结束）。",
			"empty.intro": "为这个工作区选一个分支，插件每 {seconds} 秒探测一次它的远端新提交。",
			"watch.meta": "每 {seconds} 秒探测 · 上次探测 {time}",
			"watch.metaNever": "每 {seconds} 秒探测",
			"counts": "本地领先 {ahead} · 落后 {behind}",
			"commits.title": "新提交",
			"commits.more": "还有 {n} 个提交未列出",
			"check.now": "立即检查",
			"check.hint": "立即探测一次；如果配置了自动拉取，发现新提交时也会执行。",
			"check.pending": "检查中…",
			"status.pending": "等待首次探测…",
			"status.upToDate": "已是最新，没有新提交。",
			"status.behindNotify": "发现 {n} 个新提交（只探测，不自动拉取）。",
			"status.behindOtherBranch": "发现 {n} 个新提交；当前在 {branch}，不是 {watched}，未自动拉取。",
			"status.behindDirty": "发现 {n} 个新提交；工作区有未提交改动，未自动拉取。",
			"status.behindWorkspaceBusy": "发现 {n} 个新提交；当前工作区还有 {active} 个运行中的任务，等工作结束后再自动拉取。",
			"status.behindWorkspaceBusyNoCount": "发现 {n} 个新提交；当前工作区还有运行中的任务，等工作结束后再自动拉取。",
			"status.behindGeneric": "发现 {n} 个新提交。",
			"status.pulled": "已自动 pull，拉取 {n} 个新提交。",
			"status.pulledRebase": "已自动 pull --rebase，拉取 {n} 个新提交。",
			"status.pullFailed": "自动拉取失败：",
			"status.error.notGit": "这个工作区不是 Git 仓库：",
			"status.error.branchMissing": "找不到被监控的分支：",
			"status.error.noRemote": "被监控的分支没有可跟踪的远程分支：",
			"status.error.fetchFailed": "获取远端更新失败：",
			"status.error.gitError": "Git 操作失败：",
			"status.error.generic": "探测失败：",
			"request.notGit": "这个工作区不是 Git 仓库。",
			"request.branchMissing": "找不到这个分支。",
			"request.noRemote": "这个分支没有可跟踪的远程分支。",
			"request.badMode": "无效的自动拉取模式。",
			"request.notConfigured": "这个工作区还没有配置监控分支。",
			"request.noWorkspace": "这个会话没有工作区目录。",
			"request.untrusted": "只接受同源请求。",
			"request.badJson": "请求格式无效。",
			"request.internal": "插件内部错误。",
			"request.method": "请求方法不被允许。",
			"error.prefix": "操作失败："
		};
		const en = {
			"title": "Branch watch",
			"header.hint": "Branch watch: choose a branch to check and how to auto-pull",
			"close": "Close",
			"loading": "Loading…",
			"noSession": "No session selected, so the workspace is unknown.",
			"staleSession": "This session can't be found (it may have ended, or come from an earlier dsh process), so the workspace is unknown.",
			"resync": "Refresh status",
			"repo.notGit": "This workspace is not a Git repository: ",
			"repo.noBranches": "This repository has no local branches yet.",
			"currentBranch": "Current branch",
			"detached": "detached HEAD",
			"dirty": "uncommitted changes",
			"clean": "working tree clean",
			"setup.title": "Watch settings",
			"setup.branch": "Branch to watch",
			"setup.mode": "When new commits arrive",
			"setup.start": "Start watching",
			"setup.save": "Save settings",
			"setup.saving": "Saving…",
			"setup.starting": "Starting…",
			"setup.stopping": "Stopping…",
			"setup.stop": "Stop watching",
			"setup.noUpstream": "No upstream is recorded locally for this branch; starting the watch looks for a same-named remote branch.",
			"setup.branchMissing": "The saved watched branch {branch} no longer exists in this repository. Pick another branch and save.",
			"setup.disabledBranch": "no upstream recorded",
			"setup.upstream": "Upstream {upstream}",
			"mode.notify": "Detect only",
			"mode.pull": "Auto pull",
			"mode.rebase": "Auto pull --rebase",
			"mode.notify.help": "Detect and list new commits without changing local code.",
			"mode.pull.help": "Runs git pull on the current branch when new commits are found. Only while the watched branch is checked out, there are no uncommitted tracked changes, and no task is running in this workspace (it waits for running tasks to finish).",
			"mode.rebase.help": "Runs git pull --rebase on the current branch when new commits are found. Only while the watched branch is checked out, there are no uncommitted tracked changes, and no task is running in this workspace (it waits for running tasks to finish).",
			"empty.intro": "Pick a branch for this workspace. The plugin checks its remote branch for new commits every {seconds}s.",
			"watch.meta": "Checks every {seconds}s · last check {time}",
			"watch.metaNever": "Checks every {seconds}s",
			"counts": "{ahead} ahead · {behind} behind",
			"commits.title": "New commits",
			"commits.more": "{n} more commits not shown",
			"check.now": "Check now",
			"check.hint": "Check now; if an auto-pull mode is set, new commits are pulled too.",
			"check.pending": "Checking…",
			"status.pending": "Waiting for the first check…",
			"status.upToDate": "Up to date; no new commits.",
			"status.behindNotify": "{n} new commit(s) found (detect only; not pulled).",
			"status.behindOtherBranch": "{n} new commit(s) found; {branch} is checked out rather than {watched}, so nothing was pulled.",
			"status.behindDirty": "{n} new commit(s) found; uncommitted changes are present, so nothing was pulled.",
			"status.behindWorkspaceBusy": "{n} new commit(s) found; {active} task(s) are still running in this workspace. Auto-pull will wait until they finish.",
			"status.behindWorkspaceBusyNoCount": "{n} new commit(s) found; tasks are still running in this workspace. Auto-pull will wait until they finish.",
			"status.behindGeneric": "{n} new commit(s) found.",
			"status.pulled": "Auto pull completed: {n} new commit(s) pulled.",
			"status.pulledRebase": "Auto pull --rebase completed: {n} new commit(s) pulled.",
			"status.pullFailed": "Auto pull failed: ",
			"status.error.notGit": "This workspace is not a Git repository: ",
			"status.error.branchMissing": "The watched branch was not found: ",
			"status.error.noRemote": "The watched branch has no remote branch to track: ",
			"status.error.fetchFailed": "Failed to fetch remote updates: ",
			"status.error.gitError": "Git command failed: ",
			"status.error.generic": "Check failed: ",
			"request.notGit": "This workspace is not a Git repository.",
			"request.branchMissing": "The branch was not found.",
			"request.noRemote": "This branch has no remote branch to track.",
			"request.badMode": "Invalid auto-pull mode.",
			"request.notConfigured": "No watched branch is configured for this workspace.",
			"request.noWorkspace": "This session has no workspace directory.",
			"request.untrusted": "Only same-origin requests are accepted.",
			"request.badJson": "The request was malformed.",
			"request.internal": "Internal plugin error.",
			"request.method": "Request method is not allowed.",
			"error.prefix": "Action failed: "
		};

		// ── 工具函数 ──────────────────────────────────────────────────────────
		function stateUrl(sessionId) {
			return STATE_URL + "?session=" + encodeURIComponent(sessionId);
		}

		/** 宿主返回的错误码 → 当前语言的提示键；具体细节留在宿主日志/接口 message 里。 */
		const ERROR_MESSAGE_KEYS = {
			"not-git": "request.notGit",
			"branch-missing": "request.branchMissing",
			"no-remote": "request.noRemote",
			"bad-mode": "request.badMode",
			"not-configured": "request.notConfigured",
			"no-workspace": "request.noWorkspace",
			"untrusted": "request.untrusted",
			"bad-json": "request.badJson",
			"payload-too-large": "request.badJson",
			"internal": "request.internal",
			"method": "request.method"
		};

		function failureText(t, body, status) {
			if (body !== null && body !== undefined) {
				if (body.code === "no-session" || body.code === "bad-session") return t("staleSession");
				if (typeof body.code === "string" && ERROR_MESSAGE_KEYS[body.code] !== undefined) return t(ERROR_MESSAGE_KEYS[body.code]);
			}
			return (body && body.message) || "HTTP " + status;
		}

		function modeLabel(t, mode) {
			return mode === "pull" ? t("mode.pull") : mode === "rebase" ? t("mode.rebase") : t("mode.notify");
		}

		function modeHelp(t, mode) {
			return mode === "pull" ? t("mode.pull.help") : mode === "rebase" ? t("mode.rebase.help") : t("mode.notify.help");
		}

		function toneOf(status) {
			if (!status) return "idle";
			if (status.kind === "error" || status.kind === "pull-failed") return "error";
			if (status.kind === "behind") return "warn";
			if (status.kind === "up-to-date" || status.kind === "pulled") return "ok";
			return "idle";
		}

		function statusText(t, status) {
			if (!status) return "";
			switch (status.kind) {
				case "pending": return t("status.pending");
				case "up-to-date": return t("status.upToDate");
				case "behind": {
					const n = Number(status.behind) || 0;
					if (status.autoReason === "notify") return t("status.behindNotify", { n });
					if (status.autoReason === "workspace-busy") {
						const active = Number(status.activeTasks) || 0;
						return t(active > 0 ? "status.behindWorkspaceBusy" : "status.behindWorkspaceBusyNoCount", { n, active });
					}
					if (status.autoReason === "not-current-branch") return t("status.behindOtherBranch", { n, branch: status.currentBranch || t("detached"), watched: status.branch || "" });
					if (status.autoReason === "dirty") return t("status.behindDirty", { n });
					return t("status.behindGeneric", { n });
				}
				case "pulled":
					return t(status.pullMethod === "rebase" ? "status.pulledRebase" : "status.pulled", { n: Number(status.pulledCount) || 0 });
				case "pull-failed": return t("status.pullFailed");
				case "error": {
					const map = {
						"not-git": "status.error.notGit",
						"branch-missing": "status.error.branchMissing",
						"no-remote": "status.error.noRemote",
						"fetch-failed": "status.error.fetchFailed",
						"git-error": "status.error.gitError"
					};
					return t(map[status.errorCode] || "status.error.generic");
				}
				default: return status.message || "";
			}
		}

		function defaultBranchOf(repo) {
			const branches = Array.isArray(repo?.branches) ? repo.branches : [];
			if (branches.length === 0) return "";
			// 默认就是当前分支：用户点开看到的是正在工作的分支，而不是某个恰好有上游的分支。
			const current = branches.find((b) => b.name === repo.currentBranch);
			if (current) return current.name;
			const withUpstream = branches.find((b) => b.upstream);
			if (withUpstream) return withUpstream.name;
			return branches[0].name;
		}

		// ── 浮层开关的共享状态（同一插件里的按钮与浮层） ──────────────────────
		function createPopoverStore() {
			let current = { open: false, sessionId: null, anchor: null, trigger: null };
			const listeners = new Set();
			const publish = (next) => {
				current = next;
				for (const listener of [...listeners]) {
					try {
						listener();
					} catch (error) {
						console.error("git-watch: popover listener failed", error);
					}
				}
			};
			return {
				get: () => current,
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				open(sessionId, anchor, trigger = null) {
					publish({ open: true, sessionId, anchor, trigger });
				},
				/**
				 * 关闭浮层。`restoreFocus: true` 用于 Esc 与关闭按钮：把焦点还给标题栏触发按钮；
				 * 点外部或窗口尺寸变化时不要传，避免抢走用户刚点中的控件焦点。
				 */
				close(options) {
					if (!current.open) return;
					const trigger = current.trigger;
					publish({ ...current, open: false });
					if (options && options.restoreFocus === true && trigger && typeof trigger.focus === "function" && trigger.isConnected !== false) {
						try {
							trigger.focus();
						} catch {
							// 触发按钮可能已被移除；此时不强行找替代焦点。
						}
					}
				},
				toggle(sessionId, anchor, trigger = null) {
					if (current.open && current.sessionId === sessionId) {
						publish({ ...current, open: false });
					} else {
						publish({ open: true, sessionId, anchor, trigger });
					}
				}
			};
		}

		function usePopoverState(popover) {
			const [state, setState] = useState(() => popover.get());
			useEffect(() => popover.subscribe(() => setState(popover.get())), [popover]);
			return state;
		}

		// ── 图标 ──────────────────────────────────────────────────────────────
		/** 分支 fork 图标：上方左右两个节点经分叉汇到下方节点。 */
		function BranchGlyph({ size = 16, className }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", className, "aria-hidden": "true" },
				h("circle", { cx: "4.25", cy: "3.25", r: "1.75", stroke: "currentColor", strokeWidth: "1.3" }),
				h("circle", { cx: "11.75", cy: "3.25", r: "1.75", stroke: "currentColor", strokeWidth: "1.3" }),
				h("circle", { cx: "8", cy: "12.75", r: "1.75", stroke: "currentColor", strokeWidth: "1.3" }),
				h("path", { d: "M4.25 5v1.1c0 1.1.7 1.8 1.8 1.8h4c1.1 0 1.7-.7 1.7-1.8V5M8 7.9v3.1", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round" })
			);
		}

		function CloseGlyph() {
			return h("svg", { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" },
				h("path", { d: "M2.5 2.5l7 7M9.5 2.5l-7 7", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round" })
			);
		}

		// ── 标题栏入口按钮（conversation.session.header.utilities） ────────────
		function GitWatchHeaderAction({ sessionId, popover, t }) {
			const state = usePopoverState(popover);
			const expanded = state.open && state.sessionId === sessionId;
			const label = t("header.hint");
			return h("span", { className: "gw-wrap" },
				h("button", {
					type: "button",
					className: "gw-headBtn",
					title: label,
					"aria-label": label,
					"aria-haspopup": "dialog",
					"aria-expanded": expanded,
					"data-git-watch-trigger": true,
					onClick: (event) => {
						const trigger = event.currentTarget;
						const rect = trigger.getBoundingClientRect();
						popover.toggle(sessionId, { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }, trigger);
					}
				}, h(BranchGlyph, { size: 16 }))
			);
		}

		// ── 监控浮层（shell.overlay） ─────────────────────────────────────────
		function GitWatchOverlay({ popover, t }) {
			const state = usePopoverState(popover);
			if (!state.open || typeof state.sessionId !== "string" || state.sessionId === "") return null;
			return h(GitWatchPanel, {
				key: state.sessionId,
				sessionId: state.sessionId,
				anchor: state.anchor,
				onClose: () => popover.close({ restoreFocus: true }),
				onDismiss: () => popover.close(),
				t
			});
		}

		function GitWatchPanel({ sessionId, anchor, onClose, onDismiss, t }) {
			const rootRef = useRef(null);
			// 轮询与动作的竞态保护：动作进行中不发轮询请求；动作开始/结束时递增序号，
			// 让动作之前发出、动作之后才返回的 GET 结果被丢弃。
			const pollSeq = useRef(0);
			const mutating = useRef(false);
			const [data, setData] = useState(null);
			const [loading, setLoading] = useState(true);
			const [loadError, setLoadError] = useState("");
			const [actionError, setActionError] = useState("");
			const [busy, setBusy] = useState(null); // "save" | "check" | "clear" | null
			const [formBranch, setFormBranch] = useState("");
			const [formMode, setFormMode] = useState("notify");
			const [reloadToken, setReloadToken] = useState(0);

			// 初始读取 + 每 3 秒刷新（后台宿主每 30 秒真实探测一次）
			useEffect(() => {
				let stopped = false;
				let timer = null;
				const tick = async () => {
					const seq = pollSeq.current;
					try {
						if (!mutating.current) {
							const res = await fetch(stateUrl(sessionId), { cache: "no-store" });
							const body = await res.json().catch(() => null);
							if (stopped) return;
							// 动作期间（mutating）或动作边界（seq 变化）的旧响应不覆盖新状态。
							if (!mutating.current && seq === pollSeq.current) {
								if (body === null || body.ok !== true) {
									setLoadError(failureText(t, body, res.status));
								} else {
									setData(body);
									setLoadError("");
								}
							}
						}
					} catch (error) {
						if (!stopped && seq === pollSeq.current) setLoadError(String((error && error.message) || error));
					} finally {
						if (!stopped) {
							setLoading(false);
							timer = setTimeout(tick, 3000);
						}
					}
				};
				tick();
				return () => {
					stopped = true;
					if (timer !== null) clearTimeout(timer);
				};
			}, [sessionId, t, reloadToken]);

			// 打开的浮层随外部点击 / Esc 关闭；点在标题栏触发按钮上不关（交给按钮的 toggle）
			useEffect(() => {
				const onPointerDown = (event) => {
					const target = event.target;
					if (rootRef.current !== null && target instanceof Node && rootRef.current.contains(target)) return;
					if (target instanceof Element && target.closest("[data-git-watch-trigger]") !== null) return;
					onDismiss();
				};
				const onKeyDown = (event) => {
					if (event.key === "Escape") onClose();
				};
				const onResize = () => onDismiss();
				document.addEventListener("pointerdown", onPointerDown, true);
				document.addEventListener("keydown", onKeyDown);
				window.addEventListener("resize", onResize);
				return () => {
					document.removeEventListener("pointerdown", onPointerDown, true);
					document.removeEventListener("keydown", onKeyDown);
					window.removeEventListener("resize", onResize);
				};
			}, [onClose, onDismiss]);

			// 打开后把焦点移入浮层，Esc 关闭对键盘用户也生效
			useEffect(() => {
				if (rootRef.current !== null) rootRef.current.focus();
			}, []);

			// 数据里的配置变化时同步表单（用户正在改时不会被轮询覆盖）
			const watchBranch = data?.watch?.branch;
			const watchMode = data?.watch?.mode;
			const repoRoot = data?.repo?.root;
			useEffect(() => {
				if (data === null) return;
				if (data.watch) {
					const list = data.repo && data.repo.ok && Array.isArray(data.repo.branches) ? data.repo.branches : [];
					const exists = list.some((b) => b.name === data.watch.branch);
					// 保存的分支被删/改名时，表单先落到可选分支上，同时界面会提示重新选择。
					setFormBranch(exists ? data.watch.branch : (defaultBranchOf(data.repo) || data.watch.branch));
					setFormMode(data.watch.mode);
				} else if (data.repo && data.repo.ok) {
					setFormBranch((current) => {
						const branches = Array.isArray(data.repo.branches) ? data.repo.branches : [];
						if (current !== "" && branches.some((b) => b.name === current)) return current;
						return defaultBranchOf(data.repo);
					});
				}
			}, [watchBranch, watchMode, repoRoot]);

			const request = useCallback(async (url, payload) => {
				const res = await fetch(url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					cache: "no-store",
					body: JSON.stringify(payload)
				});
				const body = await res.json().catch(() => null);
				if (body === null || body.ok !== true) throw new Error(failureText(t, body, res.status));
				return body.state;
			}, [t]);

			const runAction = useCallback(async (kind, fn) => {
				if (busy !== null) return;
				mutating.current = true;
				pollSeq.current += 1;
				setBusy(kind);
				setActionError("");
				try {
					const next = await fn();
					if (next !== undefined && next !== null) setData(next);
				} catch (error) {
					setActionError(String((error && error.message) || error));
				} finally {
					mutating.current = false;
					pollSeq.current += 1;
					setBusy(null);
				}
			}, [busy]);

			const onSave = () => runAction("save", async () => {
				const next = await request(WATCH_URL, { session: sessionId, branch: formBranch, mode: formMode });
				setFormBranch(next?.watch?.branch ?? formBranch);
				setFormMode(next?.watch?.mode ?? formMode);
				return next;
			});
			const onCheck = () => runAction("check", () => request(CHECK_URL, { session: sessionId }));
			const onStop = () => runAction("clear", async () => {
				const next = await request(CLEAR_URL, { session: sessionId });
				setFormMode("notify");
				return next;
			});

			// 浮层位置：锚定在触发按钮下方靠右对齐；小屏不超出视口
			const viewportWidth = typeof window === "undefined" ? 1024 : window.innerWidth;
			const viewportHeight = typeof window === "undefined" ? 768 : window.innerHeight;
			const margin = 12;
			const width = Math.min(380, viewportWidth - margin * 2);
			const right = anchor
				? Math.max(margin, Math.min(viewportWidth - width - margin, viewportWidth - anchor.right))
				: margin;
			const top = anchor ? Math.max(margin, Math.min(anchor.bottom + 8, viewportHeight - 180)) : 64;
			const maxHeight = Math.max(180, viewportHeight - top - margin);
			const style = {
				top: top + "px",
				right: right + "px",
				width: width + "px",
				maxHeight: maxHeight + "px"
			};

			const repo = data && data.repo ? data.repo : null;
			const branches = repo && repo.ok && Array.isArray(repo.branches) ? repo.branches : [];
			const selectedBranch = branches.find((b) => b.name === formBranch) || null;
			const seconds = Math.round(Number(data && data.intervalMs ? data.intervalMs : 30000) / 1000);
			const canSave = selectedBranch !== null && busy === null;
			const dirtyConfig = data !== null && data.watch !== null && data.watch !== undefined && (formBranch !== data.watch.branch || formMode !== data.watch.mode);
			const savedBranchMissing = data !== null && data.watch !== null && data.watch !== undefined && branches.length > 0 && !branches.some((b) => b.name === data.watch.branch);

			const header = h("div", { className: "gw-head" },
				h("span", { className: "gw-headIcon" }, h(BranchGlyph, { size: 16 })),
				h("span", { className: "gw-headTitle" }, t("title")),
				repo && repo.ok ? h("span", { className: "gw-repo", title: repo.root }, repo.name) : null,
				h("button", {
					type: "button",
					className: "gw-x",
					title: t("close"),
					"aria-label": t("close"),
					onClick: onClose
				}, h(CloseGlyph))
			);

			let content = null;
			if (loading && data === null) {
				content = h("div", { className: "gw-state", role: "status" }, t("loading"));
			} else if (data === null) {
				content = h("div", { className: "gw-body" },
					h("p", { className: "gw-error", role: "alert" }, loadError !== "" ? loadError : t("status.error.generic")),
					h("div", { className: "gw-row" },
						h("button", { type: "button", className: "gw-btn", onClick: () => { setLoadError(""); setLoading(true); setReloadToken((value) => value + 1); } }, t("resync"))
					)
				);
			} else if (repo === null || repo.ok !== true) {
				content = h("div", { className: "gw-body" },
					h("p", { className: "gw-error", role: "alert" }, t("repo.notGit") + String(repo?.message ?? "")),
					loadError !== "" ? h("p", { className: "gw-error", role: "alert" }, loadError) : null
				);
			} else {
				const status = data.status;
				const hasWatch = data.watch !== null && data.watch !== undefined;
				const commits = status && Array.isArray(status.newCommits) ? status.newCommits : [];
				const behind = status ? Number(status.behind) || 0 : 0;
				const ahead = status ? Number(status.ahead) || 0 : 0;
				const detail = status && (status.kind === "pull-failed" || status.kind === "error") ? String(status.detail || "") : "";

				const statusCard = hasWatch && status ? h("div", { className: "gw-status", "data-tone": toneOf(status), "data-gw-status": status.kind },
					h("div", { className: "gw-statusLine", role: "status" },
						h("span", { className: "gw-dot", "aria-hidden": "true" }),
						h("span", null, statusText(t, status) + (detail === "" ? "" : " " + detail.split(/\r?\n/)[0]))
					),
					detail !== "" && detail !== detail.split(/\r?\n/)[0] ? h("pre", { className: "gw-detail" }, detail) : null,
					h("div", { className: "gw-meta" },
						status.checkedAt
							? t("watch.meta", { seconds, time: new Date(status.checkedAt).toLocaleTimeString() })
							: t("watch.metaNever", { seconds })
					),
					status.currentBranch !== data.watch.branch
						? h("div", { className: "gw-meta" }, t("currentBranch") + ": " + (status.currentBranch || t("detached")))
						: null,
					ahead > 0 || behind > 0 ? h("div", { className: "gw-meta" }, t("counts", { ahead, behind })) : null,
					commits.length > 0 ? h("div", { className: "gw-commits" },
						h("div", { className: "gw-commitsTitle" }, t("commits.title")),
						commits.map((commit, index) => h("div", { className: "gw-commit", key: String(commit.hash || index) },
							h("span", { className: "gw-hash" }, String(commit.hash || "")),
							h("span", { className: "gw-subject", title: String(commit.subject || "") }, String(commit.subject || "")),
							h("span", { className: "gw-author", title: String(commit.author || "") }, String(commit.author || ""))
						)),
						behind > commits.length ? h("div", { className: "gw-moreCommits" }, t("commits.more", { n: behind - commits.length })) : null
					) : null
				) : null;

				const busyAction = busy !== null;
				const form = h("div", { className: "gw-form" },
					hasWatch ? h("div", { className: "gw-row" },
						h("button", {
							type: "button",
							className: "gw-btn",
							"data-variant": "primary",
							title: t("check.hint"),
							disabled: busyAction,
							onClick: onCheck
						}, busy === "check" ? t("check.pending") : t("check.now")),
						h("button", {
							type: "button",
							className: "gw-btn",
							"data-variant": "danger",
							disabled: busyAction,
							onClick: onStop
						}, busy === "clear" ? t("setup.stopping") : t("setup.stop"))
					) : null,
					h("label", { className: "gw-label" },
						h("span", null, t("setup.branch")),
						h("select", {
							className: "gw-select",
							value: formBranch,
							disabled: busyAction || branches.length === 0,
							onChange: (event) => setFormBranch(event.target.value)
						}, branches.map((branch) => h("option", {
							key: branch.name,
							value: branch.name
						}, branch.name + (branch.upstream ? "  (" + branch.upstream + ")" : "  (" + t("setup.disabledBranch") + ")"))))
					),
					selectedBranch && (!selectedBranch.upstream) ? h("p", { className: "gw-help" }, t("setup.noUpstream")) : null,
					h("label", { className: "gw-label" },
						h("span", null, t("setup.mode")),
						h("select", {
							className: "gw-select",
							value: formMode,
							disabled: busyAction,
							onChange: (event) => setFormMode(event.target.value)
						},
							h("option", { value: "notify" }, t("mode.notify")),
							h("option", { value: "pull" }, t("mode.pull")),
							h("option", { value: "rebase" }, t("mode.rebase"))
						)
					),
					h("p", { className: "gw-help" }, modeHelp(t, formMode)),
					h("div", { className: "gw-row" },
						hasWatch
							? h("button", {
								type: "button",
								className: "gw-btn",
								"data-variant": "primary",
								disabled: !canSave || !dirtyConfig,
								onClick: onSave
							}, busy === "save" ? t("setup.saving") : t("setup.save"))
							: h("button", {
								type: "button",
								className: "gw-btn",
								"data-variant": "primary",
								disabled: !canSave,
								onClick: onSave
							}, busy === "save" ? t("setup.starting") : t("setup.start"))
					)
				);

				content = h("div", { className: "gw-body" },
					hasWatch ? statusCard : h("p", { className: "gw-empty" }, t("empty.intro", { seconds })),
					branches.length === 0 ? h("p", { className: "gw-empty" }, t("repo.noBranches")) : null,
					savedBranchMissing ? h("p", { className: "gw-help" }, t("setup.branchMissing", { branch: data.watch.branch })) : null,
					h("div", { className: "gw-meta" },
						t("currentBranch") + ": " + (repo.currentBranch || t("detached")) + " · " + (repo.dirty ? t("dirty") : t("clean"))
					),
					loadError !== "" ? h("p", { className: "gw-error", role: "alert" }, loadError) : null,
					actionError !== "" ? h("p", { className: "gw-error", role: "alert" }, t("error.prefix") + actionError) : null,
					form
				);
			}

			return h("div", {
				ref: rootRef,
				className: "gw-pop",
				style,
				role: "dialog",
				"aria-label": t("title"),
				tabIndex: -1
			}, header, content);
		}

		// ── plugin entry ──────────────────────────────────────────────────────
		const inject = ["slots", "locale"];

		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			const popover = createPopoverStore();
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "git-watch: dictionaries");
			// 顺序 -20：排在会话标题栏右侧工具区所有内置项（最小 -10）之前，即截图红框位置。
			ctx.effect(() => ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities",
				id: "dsh-plugin-git-watch",
				order: -20,
				locale: NS,
				inject: (sessionId) => ({ sessionId, popover })
			}, GitWatchHeaderAction)), "git-watch: header action");
			ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "dsh-plugin-git-watch.popover",
				order: 120,
				locale: NS,
				inject: () => ({ popover })
			}, GitWatchOverlay)), "git-watch: overlay");
			ctx.effect(() => () => popover.close(), "git-watch: close overlay on unload");
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.GitWatchHeaderAction = GitWatchHeaderAction;
		exports.GitWatchPanel = GitWatchPanel;
		exports.GitWatchOverlay = GitWatchOverlay;
		exports.BranchGlyph = BranchGlyph;
		exports.createPopoverStore = createPopoverStore;
		exports.statusText = statusText;
		exports.failureText = failureText;
		exports.toneOf = toneOf;
		exports.defaultBranchOf = defaultBranchOf;
		exports.stateUrl = stateUrl;
		return module.exports;
	}
});
