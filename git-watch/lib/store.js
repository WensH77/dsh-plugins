// dsh-plugin-git-watch — 监控配置的持久化。
//
// 只保存用户的可编辑选择（每个仓库根目录一个 `{branch, mode}`），不保存探测状态；
// 状态是派生数据，宿主重启后由第一次轮询重新算出。文件位于
// <DSH_HOME>/git-watch/state.json，写入采用临时文件 + rename 的原子替换。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';

const STORE_VERSION = 1;
const MODES = ['notify', 'pull', 'rebase'];

/** 配置文件的绝对路径（每次调用都按当前 DSH_HOME 解析，便于测试替换环境）。 */
function stateFilePath() {
  return dshHomePath('git-watch', 'state.json');
}

function emptyStore() {
  return { version: STORE_VERSION, watches: {} };
}

/** 只保留形状正确的记录；坏条目丢弃，避免单个手改错误让整个插件失效。 */
function normalizeStore(raw) {
  const store = emptyStore();
  if (raw === null || typeof raw !== 'object') return store;
  const watches = raw.watches;
  if (watches === null || typeof watches !== 'object' || Array.isArray(watches)) return store;
  for (const [root, entry] of Object.entries(watches)) {
    if (typeof root !== 'string' || root === '' || entry === null || typeof entry !== 'object') continue;
    if (typeof entry.branch !== 'string' || entry.branch === '') continue;
    if (!MODES.includes(entry.mode)) continue;
    store.watches[root] = {
      branch: entry.branch,
      mode: entry.mode,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now()
    };
  }
  return store;
}

/** 读取配置；文件不存在或损坏时返回空配置（损坏内容由调用方决定是否告警）。 */
async function loadStore(filePath = stateFilePath()) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return emptyStore();
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyStore();
  }
  return normalizeStore(parsed);
}

/** 原子写入配置，权限 0600（可能含本机路径信息，但不含凭据）。 */
async function saveStore(store, filePath = stateFilePath()) {
  const normalized = normalizeStore(store);
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = filePath + '.' + process.pid + '.tmp';
  await writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, filePath);
}

export { STORE_VERSION, emptyStore, loadStore, normalizeStore, saveStore, stateFilePath };
