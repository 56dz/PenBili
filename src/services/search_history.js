// 搜索历史（本地，schema 版本化）。只存关键词字符串，不存结果。
// 存储走 storage.js（$falcon.jsapi.storage 对象形态，带超时与串行写）。
import { KEYS, getJson, setJson } from './storage.js';

export const SEARCH_HISTORY_VERSION = 1;
export const MAX_SEARCH_HISTORY = 20;
// 与输入框 maxlength 一致：超长的是脏数据
const MAX_KW_LEN = 30;

function cleanKw(v) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_KW_LEN) return '';
  return s;
}

// 容错：非对象 / 旧版本 / 脏条目 → 空或裁剪后的干净列表（newest-first，去重，封顶）
export function normalizeSearchHistory(raw) {
  const empty = { version: SEARCH_HISTORY_VERSION, items: [] };
  if (!raw || typeof raw !== 'object') return empty;
  if (raw.version !== SEARCH_HISTORY_VERSION) return empty;
  if (!Array.isArray(raw.items)) return empty;
  const items = [];
  const seen = {};
  for (let i = 0; i < raw.items.length && items.length < MAX_SEARCH_HISTORY; i++) {
    const kw = cleanKw(raw.items[i]);
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen[key]) continue;
    seen[key] = 1;
    items.push(kw);
  }
  return { version: SEARCH_HISTORY_VERSION, items: items };
}

// 新关键词置顶；同词（忽略大小写）只保留最新一次（纯函数）
export function pushSearchHistory(items, kw) {
  const k = cleanKw(kw);
  const base = Array.isArray(items) ? items : [];
  if (!k) return normalizeSearchHistory({ version: SEARCH_HISTORY_VERSION, items: base }).items;
  return normalizeSearchHistory({ version: SEARCH_HISTORY_VERSION, items: [k].concat(base) }).items;
}

export function removeSearchHistory(items, kw) {
  const k = cleanKw(kw).toLowerCase();
  const base = Array.isArray(items) ? items : [];
  return normalizeSearchHistory({
    version: SEARCH_HISTORY_VERSION,
    items: base.filter((x) => cleanKw(x).toLowerCase() !== k)
  }).items;
}

export async function loadSearchHistory() {
  return normalizeSearchHistory(await getJson(KEYS.searchHistory, null)).items;
}

export function saveSearchHistory(items) {
  return setJson(KEYS.searchHistory, normalizeSearchHistory({ version: SEARCH_HISTORY_VERSION, items: items }));
}
