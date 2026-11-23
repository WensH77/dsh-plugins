// dsh-plugin-session-delete — 浏览器端。
//
// 会话右键菜单里，在「取消归档」下面加一项「删除会话」（只在已归档会话上出现），
// 点击先弹确认框，确认后 POST 宿主 /session-delete/delete，把该会话的本机历史删掉。
//
// 为什么排在 order 700 且带 afterContent: true：
// 原生「归档 / 取消归档」是 order 600 + afterContent: true，`afterContent` 的项被切到
// 菜单 footer 组；footer 内部仍按 order 升序，所以新项必须同时满足这两点才落在它下面，
// 漏掉 afterContent 会被排到正文区、反而跑到「取消归档」上面。
//
// 删除成功后侧边栏要自己刷新：宿主 workspace 账本的改动会经 domain 推送过来，但会话
// 列表是单独拉取的，所以再调一次 ctx.sessions.refresh()。
window.__ModuleLoader__.load({
	id: 'dsh-plugin-session-delete',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		const react = require('react');
		const h = react.createElement;
		const { useCallback, useEffect, useRef, useState } = react;

		const NS = 'sessionDelete';
		const DELETE_URL = '/session-delete/delete';
		/** 与宿主 `lib/index.js` 的 DELETE_PATH 一致。 */
		const MENU_ICON = 'session-delete.trash';

		// ── styles（注入一次，重复加载不叠加） ────────────────────────────────
		const css = [
			'.sd-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur)}',
			'.sd-dialog{width:min(440px,100%);box-sizing:border-box;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:20px;display:flex;flex-direction:column;gap:10px;outline:none;max-height:calc(100dvh - 48px);overflow:auto}',
			'.sd-title{margin:0;font-size:15px;font-weight:600;line-height:1.4}',
			'.sd-desc{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary)}',
			'.sd-name{color:var(--dsw-alias-label-primary);font-weight:600}',
			'.sd-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}',
			'.sd-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:6px}',
			'.sd-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 14px;font-size:13px;line-height:1.4;cursor:pointer}',
			'.sd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
			'.sd-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
			'.sd-btn:disabled{opacity:.6;cursor:default}',
			'.sd-btn[data-variant=danger]{color:var(--dsw-alias-state-error-primary)}',
			'.sd-btn[data-variant=danger]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}',
			'.sd-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}'
		].join('');
		const tagId = 'dsh-plugin-session-delete/confirm.css';
		if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {
			const tag = document.createElement('style');
			tag.dataset.plugin = 'dsh-plugin-session-delete';
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}

		// ── 文案 ──────────────────────────────────────────────────────────────
		const zh = {
			'menu.deleteSession': '删除会话',
			'menu.failure': '删除失败，请稍后重试',
			'menu.openElsewhere': '这个会话正在页面上打开，先切到别的会话再删',
			'dialog.title': '删除这个会话？',
			'dialog.description': '「{title}」的本机会话历史会被永久删除，无法恢复。',
			'dialog.warning': '会删除会话日志、投影缓存与指向它的定时任务。附件与其它会话不受影响。',
			'dialog.cancel': '取消',
			'dialog.confirm': '删除',
			'dialog.pending': '正在删除…',
			'dialog.failed': '删除失败，请稍后重试',
			'dialog.notArchived': '这个会话已不在归档列表，可能已经被删掉了',
			'dialog.live': '这个会话还有 Agent 在跑（刚归档时它可能正在停止），稍等片刻再试；重启 dsh web 也能释放占用',
			'dialog.untitled': '未命名会话',
			'dialog.remote': '只接受本部署页面发来的请求',
			'dialog.badSession': '这个会话 ID 不受支持',
			'toast.deleted': '已删除会话「{title}」',
			'toast.deletedLoaded': '已删除会话「{title}」；它还挂在本次运行里，重启 dsh web 后会从列表消失'
		};
		const en = {
			'menu.deleteSession': 'Delete session',
			'menu.failure': 'Delete failed. Try again later.',
			'menu.openElsewhere': 'This session is open in the page. Switch to another session before deleting it.',
			'dialog.title': 'Delete this session?',
			'dialog.description': 'The local session history of “{title}” will be deleted permanently. This cannot be undone.',
			'dialog.warning': 'Removes the session log, its projection cache, and scheduled tasks aimed at it. Attachments and other sessions are not affected.',
			'dialog.cancel': 'Cancel',
			'dialog.confirm': 'Delete',
			'dialog.pending': 'Deleting…',
			'dialog.failed': 'Delete failed. Try again later.',
			'dialog.notArchived': 'This session is no longer in the archived list; it may already be deleted.',
			'dialog.live': 'An agent is still running for this session (it may be stopping after the archive). Retry in a moment; restarting dsh web also releases it.',
			'dialog.untitled': 'Untitled session',
			'dialog.remote': 'Only requests from this deployment are accepted',
			'dialog.badSession': 'This session id is not supported',
			'toast.deleted': 'Deleted session “{title}”',
			'toast.deletedLoaded': 'Deleted session “{title}”. It is still loaded in this run; restart dsh web and it disappears from the list.'
		};

		// ── glyph：垃圾桶（16px outline，与菜单其它图标同一套线） ──────────────
		function TrashIcon() {
			return h('svg', {
				viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
				'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true
			},
			h('path', { d: 'M2.6 4.4h10.8' }),
			h('path', { d: 'M6.2 4.4V3.1c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3' }),
			h('path', { d: 'M4.1 4.4l.6 8.2c0 .5.4.8.9.8h4.8c.5 0 .9-.3.9-.8l.6-8.2' }),
			h('path', { d: 'M6.7 6.9v3.6M9.3 6.9v3.6' }));
		}

		/**
		 * 一个最小 observable：只实现槽位 hook 需要的 getSnapshot / subscribe。
		 * 引用不变时 uSES 不会重渲染，所以 set 只在值真的换了时才通知。
		 * @param initial - 初始值。
		 * @returns 带 set 的快照存储。
		 */
		function createStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				getSnapshot: () => value,
				subscribe(listener) {
					listeners.add(listener);
					return () => { listeners.delete(listener); };
				},
				set(next) {
					if (Object.is(next, value)) return;
					value = next;
					for (const listener of [...listeners]) listener();
				}
			};
		}

		/**
		 * 宿主错误码 → 本地化文案；认不出的码回落宿主 message，再回落通用失败文案。
		 * @param body - 宿主响应体。
		 * @param t - 本命名空间的翻译函数。
		 * @returns 展示给用户的失败文案。
		 */
		function failureText(body, t) {
			switch (body?.code) {
				case 'not-archived': return t('dialog.notArchived');
				case 'live': return t('dialog.live');
				case 'remote': return t('dialog.remote');
				case 'bad-session': return t('dialog.badSession');
				default:
					// 宿主 message 可能是英文报错或绝对路径（500 的 ENOENT 一类），不往界面上放。
					console.warn('session-delete: 宿主返回未映射的失败响应', body);
					return t('dialog.failed');
			}
		}

		/**
		 * 注册菜单项、图标与确认框。
		 * @param ctx - 客户端上下文。
		 */
		function apply(ctx) {
			/** 待确认删除的会话；null = 不显示确认框。放在 apply 里，插件重载不会残留上一次的待确认。 */
			const pending = createStore(null);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: dictionaries');
			const t = ctx.locale.bind(NS);
			const notify = (text, success) => {
				try { ctx.contextMenus.notify(text, success === true); } catch (error) { console.warn('session-delete: 提示条不可用', error); }
			};

			ctx.slots.inject('contextMenu.icon', function* () {
				yield ctx.slots.register({ name: 'contextMenu.icon', key: MENU_ICON }, TrashIcon);
			});

			ctx.effect(() => ctx.contextMenus.register({
				id: 'session-delete.delete',
				target: 'session',
				order: 700,
				observe: () => [ctx.workspaces.list, ctx.locale],
				resolve: (target) => {
					const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId);
					if (!archived) return [];
					return [{
						id: 'delete',
						label: t('menu.deleteSession'),
						icon: { key: MENU_ICON },
						danger: true,
						separatorBefore: true,
						afterContent: true,
						failureLabel: t('menu.failure'),
						run: () => {
							// 正在主视图里打开的会话先拦一下：宿主已经把它加载着，删掉会让那个视图指着
							// 一个不存在的会话。切到别的会话之后 retainedBy.mainView 会归零。
							const row = ctx.sessions.list.getSnapshot().byId[target.sessionId];
							if ((row?.retainedBy?.mainView ?? 0) > 0) {
								notify(t('menu.openElsewhere'));
								return;
							}
							pending.set({ sessionId: target.sessionId, displayTitle: target.displayTitle });
						}
					}];
				}
			}), 'session-delete: archived session menu');

			/**
			 * 确认框：读 pending 存储，确认后调宿主端点。
			 * @param props - 槽位运行时、本命名空间文案与注入的 pending 存储。
			 * @returns 弹窗，或 null。
			 */
			function DeleteConfirmOverlay(props) {
				const { useSessionDelete } = props;
				const state = useSessionDelete(current => current);
				const [busy, setBusy] = useState(false);
				const [error, setError] = useState(null);
				const dialogRef = useRef(null);
				const closed = useRef(false);

				useEffect(() => {
					if (state === null) {
						closed.current = false;
						setBusy(false);
						setError(null);
					}
				}, [state]);

				const close = useCallback(() => {
					if (closed.current) return;
					closed.current = true;
					pending.set(null);
				}, []);

				useEffect(() => {
					if (state === null) return undefined;
					// 照原生 Modal 的行为：记住打开前的焦点、聚焦主按钮、Tab 在弹窗内循环、关闭时归还焦点。
					const previous = document.activeElement;
					const focusable = () => [...(dialogRef.current?.querySelectorAll?.('button:not(:disabled)') ?? [])];
					focusable()[1]?.focus();
					const onKeyDown = (event) => {
						if (event.key === 'Escape') {
							event.stopPropagation();
							if (!busy) close();
							return;
						}
						if (event.key !== 'Tab') return;
						const list = focusable();
						if (list.length === 0) return;
						const first = list[0];
						const last = list[list.length - 1];
						if (event.shiftKey && document.activeElement === first) {
							event.preventDefault();
							last?.focus();
						} else if (!event.shiftKey && document.activeElement === last) {
							event.preventDefault();
							first?.focus();
						}
					};
					document.addEventListener('keydown', onKeyDown, true);
					return () => {
						document.removeEventListener('keydown', onKeyDown, true);
						if (typeof previous?.focus === 'function') previous.focus();
					};
				}, [state, busy, close]);

				if (state === null) return null;
				const title = typeof state.displayTitle === 'string' && state.displayTitle.trim() !== ''
					? state.displayTitle
					: t('dialog.untitled');

				const confirm = async () => {
					setBusy(true);
					setError(null);
					try {
						const response = await fetch(`${DELETE_URL}?session=${encodeURIComponent(state.sessionId)}`, {
							method: 'POST',
							cache: 'no-store'
						});
						const body = await response.json().catch(() => null);
						if (!response.ok || body?.ok !== true) {
							// 账本已经清掉、磁盘没删成的会话会回 not-archived：顺手刷新，别让旧行赖着。
							if (body?.code === 'not-archived') void ctx.sessions.refresh().catch(() => {});
							setError(failureText(body, t));
							setBusy(false);
							return;
						}
						close();
						notify(t(body?.stillLoaded === true ? 'toast.deletedLoaded' : 'toast.deleted', { title }), true);
						void ctx.sessions.refresh().catch((error) => {
							console.warn('session-delete: 刷新会话列表失败', error);
						});
					} catch (failure) {
						console.warn('session-delete: 删除请求失败', failure);
						setError(t('dialog.failed'));
						setBusy(false);
					}
				};

				return h('div', {
					className: 'sd-backdrop',
					onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) close(); }
				},
				h('div', {
					className: 'sd-dialog', role: 'dialog', 'aria-modal': 'true',
					'aria-labelledby': 'sd-dialog-title', 'aria-describedby': 'sd-dialog-desc',
					tabIndex: -1, ref: dialogRef
				},
				h('h2', { className: 'sd-title', id: 'sd-dialog-title' }, t('dialog.title')),
				h('p', { className: 'sd-desc', id: 'sd-dialog-desc' },
					t('dialog.description', { title })),
				h('p', { className: 'sd-desc' }, t('dialog.warning')),
				busy ? h('p', { className: 'sd-sr', role: 'status' }, t('dialog.pending')) : null,
				error === null ? null : h('p', { className: 'sd-error', role: 'alert' }, error),
				h('div', { className: 'sd-actions' },
					h('button', { type: 'button', className: 'sd-btn', onClick: close, disabled: busy }, t('dialog.cancel')),
					h('button', {
						type: 'button', className: 'sd-btn', 'data-variant': 'danger',
						onClick: confirm, disabled: busy
					}, busy ? t('dialog.pending') : t('dialog.confirm')))));
			}

			ctx.slots.inject('shell.overlay', () => ctx.slots.register({
				name: 'shell.overlay',
				id: 'session-delete.confirm',
				order: 100,
				locale: NS,
				inject: () => ({ hooks: { sessionDelete: pending } })
			}, DeleteConfirmOverlay));
		}

		exports.inject = ['slots', 'locale', 'contextMenus', 'workspaces', 'sessions'];
		exports.apply = apply;
		// 测试用导出：纯函数、存储与常量。
		exports.failureText = failureText;
		exports.createStore = createStore;
		exports.MENU_ICON = MENU_ICON;
		exports.DELETE_URL = DELETE_URL;
		exports.TrashIcon = TrashIcon;
		return module.exports;
	}
});
