/**
 * 注入消息的来源标记与共用前缀。
 *
 * 两个功能共用同一个 `source.kind`：Chat 据此把消息渲染成「收到执行请求」的触发条目，
 * 而不是一条用户气泡。归属到功能的差别写在 `summary` 里（续跑是「因为服务中断，…」，
 * 自动进度汇报是「…，<progressText>」），聊天记录里一眼能看出是谁触发的。
 *
 * `kind` 是 merge-extensible 的字符串，本插件在自己的模块里声明，不需要宿主登记。
 */
const SOURCE_KIND = 'graceful-inject';
/**
 * 注入正文开头的来源说明。
 *
 * 模型看到的消息只有正文，`source` 是给 Chat 渲染用的；不写这一句，模型会把插件注入
 * 当成用户手打的要求，也就没法区分「用户现在在催」还是「插件按配置发的通知」。
 */
const NOTICE_PREFIX = '这条通知来自插件「优雅注入」（dsh-plugin-graceful-inject），';

export { NOTICE_PREFIX, SOURCE_KIND };
