/**
 * 修复执行器：每种修复规则只做一件确定性、可验证、可回滚的事。
 * preflight 重新校验当前磁盘状态（不依赖计划时的旧快照）；已修好的项返回 noop。
 * perform 只负责写与验证，备份/回滚由 service 统一处理。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWrite, bufferHasBom, errMessage, parseJsonTolerant, readBuffer, stripBom,
} from './util.js';

export const RULE_META = {
  'strip-bom': { risk: 'low', title: '移除 UTF-8 BOM' },
  'dedupe-bundles': { risk: 'low', title: '去除 bundles 重复条目' },
  'link-host-package': { risk: 'low', title: '补建宿主内置包链接' },
  'prune-compat-exemption': { risk: 'low', title: '清理过期兼容豁免' },
  'add-compat-exemption': { risk: 'low', title: '登记当前宿主版本的兼容豁免' },
  'restore-text-from-backup': { risk: 'medium', title: '从备份恢复文本文件' },
  'remove-bundle-ref': { risk: 'medium', title: '从 profile 停用故障插件' },
  'restore-json-from-backup': { risk: 'medium', title: '从备份恢复 JSON' },
  'restore-patch-from-backup': { risk: 'medium', title: '从备份恢复补丁 YAML' },
  'disable-patch-row': { risk: 'medium', title: '禁用失效的补丁行' },
  'quarantine-skill': { risk: 'medium', title: '隔离损坏的技能清单' },
  'quarantine-preset': { risk: 'medium', title: '隔离损坏的 agent 预设' },
  'remove-broken-symlink': { risk: 'medium', title: '清理悬空技能链接' },
  'agent-repair': { risk: 'medium', title: 'LLM 代理修复（编辑 agent 文件）' },
  'attach-runtime-payload': { risk: 'low', title: '补建宿主 runtime payload 目录联接' },
};

/** runtime payload 的关键入口：pnpm 入口 + node 依赖目录。 */
function payloadPaths(dir) {
  return {
    pnpm: path.join(dir, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    pnpmDist: path.join(dir, 'dependencies', 'pnpm', 'dist', 'pnpm.mjs'),
    nodeDir: path.join(dir, 'dependencies', 'node'),
    manifest: path.join(dir, 'runtime.json'),
  };
}

function payloadComplete(dir) {
  const q = payloadPaths(dir);
  const hasPnpm = fs.existsSync(q.pnpm) || fs.existsSync(q.pnpmDist);
  let hasNode = false;
  try { hasNode = fs.statSync(q.nodeDir).isDirectory(); } catch { hasNode = false; }
  return { hasPnpm, hasNode, complete: hasPnpm && hasNode, paths: q };
}

/** 合法的裸包名（含 scope），用于宿主内置包链接；拒绝任何路径逃逸。 */
const PKG_NAME_RX = /^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*$/;

function hostPackageDir(hostRoot, pkg) {
  if (typeof hostRoot !== 'string' || !hostRoot) return null;
  if (typeof pkg !== 'string' || !PKG_NAME_RX.test(pkg)) return null;
  return path.join(hostRoot, 'node_modules', ...pkg.split('/'));
}

function linkPointsTo(link, target) {
  try {
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink()) return false;
    const cur = fs.readlinkSync(link);
    return path.resolve(path.dirname(link), cur) === path.resolve(target);
  } catch { return false; }
}

/** compatibility.json 里「不含当前宿主版本」的豁免键。 */
export function staleCompatKeys(map, hostVersion) {
  if (!map || typeof map !== 'object' || !hostVersion) return [];
  return Object.entries(map)
    .filter(([, v]) => Array.isArray(v) && !v.includes(hostVersion))
    .map(([k]) => k);
}

/**
 * 把宿主版本加入 compatibility.json 某个 key（package@version）的豁免清单（纯函数）。
 * 宿主升级后 engines.dsh / peerDependencies 不含新版本 → bundle 被启动期兼容闸整包跳过（面板显示"未运行"），
 * 标准修法是显式登记 exact-version 豁免（等价 dsh plugin allow-version），而不是把插件从 bundles 移除。
 */
export function addCompatExemption(map, key, version) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { ok: false, reason: 'compatibility.json 顶层不是映射' };
  if (typeof key !== 'string' || !key) return { ok: false, reason: '缺少豁免键 key（package@version）' };
  if (typeof version !== 'string' || !version) return { ok: false, reason: '缺少宿主版本 version' };
  const cur = map[key];
  if (cur !== undefined && !Array.isArray(cur)) return { ok: false, reason: `${key} 的豁免值不是数组` };
  const list = Array.isArray(cur) ? cur.slice() : [];
  if (list.includes(version)) return { ok: true, changed: false, map, list };
  list.push(version);
  return { ok: true, changed: true, map: { ...map, [key]: list }, list };
}

/** 文本损坏判据（与 scanner 侧一致）：NUL 字节 / ≥3 处 U+FFFD / 空内容。 */
export function textDamageState(text) {
  const s = typeof text === 'string' ? text : '';
  const nul = s.includes('\u0000');
  const replacement = (s.match(/\uFFFD/g) || []).length;
  return { nul, replacement, damaged: nul || replacement >= 3, empty: s.trim().length === 0 };
}

/** 展平 Cordis 补丁/预设中的行（含 insert 与 group 的 config 列表）。 */
export function flattenRows(list, out = []) {
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (Array.isArray(item.insert)) { flattenRows(item.insert, out); continue; }
    if (typeof item.id === 'string' || typeof item.name === 'string') {
      out.push(item);
      if (item.group === true && Array.isArray(item.config)) flattenRows(item.config, out);
    }
  }
  return out;
}

function effectiveRow(rows, rowId) {
  let found = null;
  for (const r of rows) if (r && r.id === rowId) found = r;
  return found;
}

function loadYamlDoc(env, text) {
  if (!env.yaml) throw new Error('宿主 js-yaml 不可用，无法校验 YAML');
  return env.yaml.load(stripBom(text));
}

/** 删除文件符号链接或 Windows 目录 junction：unlink 失败时回退 rmdir（ junction 在 Windows 上必须 rmdir）。 */
export function removeSymlink(link) {
  try { fs.unlinkSync(link); return; } catch (e1) {
    try { fs.rmdirSync(link); return; } catch (e2) { throw e1; }
  }
}

/** LLM 代理修复（agent-repair）的边界：可改「整个 agent 及其相关文件」里的任意文本文件。 */
export const AGENT_REPAIR_MAX_FILE_BYTES = 262144;
export const AGENT_REPAIR_MAX_EDITS = 24;
export const AGENT_REPAIR_MAX_EDIT_CHARS = 20000;

function countOccurrences(text, needle) {
  let n = 0; let i = 0;
  while (needle && (i = text.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
  return n;
}

/**
 * 把 agent-repair 的 params 应用到文本：
 *   {edits:[{find,replace}]} 逐条「唯一命中的精确原文 → 新文本」替换；
 *   {content} 整文件新内容（与 edits 二选一）。
 * 返回 {ok, text, changed, reason}。find 必须唯一出现，避免改错位置。
 */
export function applyAgentRepairText(text, params) {
  const p = params || {};
  const hasEdits = Array.isArray(p.edits) && p.edits.length > 0;
  const hasContent = typeof p.content === 'string' && p.content.length > 0;
  if (hasEdits === hasContent) return { ok: false, reason: 'agent-repair 需要 edits 或 content 二选一' };
  if (hasContent) {
    if (p.content.length > AGENT_REPAIR_MAX_FILE_BYTES) return { ok: false, reason: 'content 超过 agent-repair 大小上限' };
    return { ok: true, text: p.content, changed: p.content !== text };
  }
  if (p.edits.length > AGENT_REPAIR_MAX_EDITS) return { ok: false, reason: `edits 数量超过上限（${AGENT_REPAIR_MAX_EDITS}）` };
  let out = text;
  for (const e of p.edits) {
    if (!e || typeof e !== 'object' || typeof e.find !== 'string' || e.find.length === 0) return { ok: false, reason: 'edits[].find 必须是非空字符串' };
    if (typeof e.replace !== 'string') return { ok: false, reason: 'edits[].replace 必须是字符串' };
    if (e.find.length > AGENT_REPAIR_MAX_EDIT_CHARS || e.replace.length > AGENT_REPAIR_MAX_EDIT_CHARS) return { ok: false, reason: 'edits 单条长度超限' };
    if (e.find === e.replace) return { ok: false, reason: 'edits[].find 与 replace 相同' };
    const count = countOccurrences(out, e.find);
    if (count !== 1) return { ok: false, reason: `edits 的 find 必须在当前文本中唯一命中（实际 ${count} 次）` };
    out = out.split(e.find).join(e.replace);
  }
  return { ok: true, text: out, changed: out !== text };
}

/** 修改后的文本必须仍是该文件类型的合法结构（JSON / YAML 可解析）。 */
export function checkAgentRepairPostcondition(env, file, text) {
  if (/\.json$/i.test(file)) {
    try { JSON.parse(stripBom(text)); } catch (e) { return { ok: false, reason: `修改后不是合法 JSON: ${errMessage(e)}` }; }
  } else if (/\.ya?ml$/i.test(file) && env.yaml) {
    try { env.yaml.load(text); } catch (e) { return { ok: false, reason: `修改后不是合法 YAML: ${errMessage(e)}` }; }
  }
  return { ok: true };
}

/** 当前文本是否已经处于 agent-repair 的目标状态（用于 preflight noop / 写后验证）。 */
export function agentRepairApplied(text, params) {
  const p = params || {};
  if (typeof p.content === 'string') return text === p.content;
  if (!Array.isArray(p.edits) || p.edits.length === 0) return false;
  return p.edits.every((e) => !text.includes(e.find) && (e.replace === '' || text.includes(e.replace)));
}

function validateYamlArray(env, text) {
  if (!env.yaml) throw new Error('宿主 js-yaml 不可用，无法校验 YAML');
  const doc = env.yaml.load(stripBom(text));
  if (!Array.isArray(doc)) throw new Error('YAML 顶层不是数组');
  return doc;
}

function detectIndent(text) {
  const m = /\n([ \t]+)"/.exec(text || '');
  return m ? m[1] : '  ';
}

/** 按原文件的缩进/换行/末尾换行风格渲染 JSON（writeJsonObject 与只读预览共用，保证预览与实际落盘逐字节一致）。 */
export function formatJsonObject(obj, originalText) {
  const indent = detectIndent(originalText);
  const eol = originalText && originalText.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(obj, null, indent);
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (!originalText || /\r?\n$/.test(originalText)) out += eol;
  return out;
}

function writeJsonObject(file, obj, originalText) {
  atomicWrite(file, Buffer.from(formatJsonObject(obj, originalText), 'utf8'));
}

/** 读取并解析 JSON（容忍 BOM）。 */
function loadJsonFile(file) {
  const r = readBuffer(file);
  if (!r.ok) return { ok: false, reason: r.error };
  let value;
  try { value = parseJsonTolerant(r.buf.toString('utf8')); }
  catch (e) { return { ok: false, reason: `JSON 解析失败: ${errMessage(e)}` }; }
  return { ok: true, value, text: stripBom(r.buf.toString('utf8')), raw: r.buf };
}

/** 预设文件（agent.cordis.yml）不能追加无 name 的覆盖行——其行解析器要求每行带 name。改为就地加 disabled: true。 */
export function isPresetRowFile(file) {
  const f = String(file || '').replace(/\\/g, '/');
  return f.includes('/.agent-presets/') || /\/agent\.cordis\.yml$/i.test(f);
}
function disablePresetRowInPlace(original, rowId) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);
  const idRx = /^(\s*)-\s+id:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/;
  const matches = [];
  for (let i = 0; i < lines.length; i++) {
    const m = idRx.exec(lines[i]);
    if (!m) continue;
    const id = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
    if (id === rowId) matches.push({ i, indent: m[1].length });
  }
  if (matches.length === 0) return { ok: false, reason: `预设中找不到行 ${rowId}` };
  let changed = false;
  for (let k = matches.length - 1; k >= 0; k--) {
    const { i, indent } = matches[k];
    const childIndent = indent + 2;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === '' || t.startsWith('#')) continue;
      const lead = lines[j].length - lines[j].trimStart().length;
      if (lead <= indent) { end = j; break; }
    }
    let done = false;
    for (let j = i + 1; j < end; j++) {
      const dm = /^(\s+)disabled:\s*(.*)$/.exec(lines[j]);
      if (dm) {
        if (dm[2].trim() !== 'true') { lines[j] = dm[1] + 'disabled: true'; changed = true; }
        done = true;
        break;
      }
    }
    if (!done) {
      lines.splice(i + 1, 0, ' '.repeat(childIndent) + 'disabled: true');
      changed = true;
    }
  }
  return { ok: true, text: lines.join(eol), changed };
}

/** 计算 disable-patch-row 写入后的文本（performAction 与只读预览共用，保证预览与落盘一致）。 */
export function disablePatchRowText(file, original, rowId) {
  if (isPresetRowFile(file)) {
    const hit = disablePresetRowInPlace(original, rowId);
    if (!hit.ok) return { ok: false, reason: hit.reason };
    if (!hit.changed) return { ok: true, changed: false, text: original, message: `预设行 ${rowId} 已是 disabled，无需改动` };
    return { ok: true, changed: true, text: hit.text, message: `已就地禁用预设行 ${rowId}（保留 name，不追加覆盖行）` };
  }
  const crlf = original.includes('\r\n');
  const snippet = `\n# dsh-autofix: auto-disable broken row ${rowId}\n- id: ${JSON.stringify(rowId)}\n  disabled: true\n`;
  let out = original;
  if (out.length > 0 && !/\r?\n$/.test(out)) out += crlf ? '\r\n' : '\n';
  out += crlf ? snippet.replace(/\n/g, '\r\n') : snippet;
  return { ok: true, changed: true, text: out, message: `已追加覆盖行：禁用 ${rowId}` };
}
export function preflightAction(action, env) {
  const rule = action && action.rule;
  const p = (action && action.params) || {};
  if (!rule) return { ok: false, reason: '缺少修复规则' };

  if (rule === 'strip-bom') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, reason: `读取失败: ${r.error}` };
    if (!bufferHasBom(r.buf)) return { ok: true, noop: true, message: '文件已无 BOM' };
    const stripped = r.buf.subarray(3).toString('utf8');
    if (/\.json$/i.test(p.file)) {
      try { JSON.parse(stripped); } catch (e) { return { ok: false, reason: `去 BOM 后仍不是合法 JSON: ${errMessage(e)}` }; }
    } else if (/\.ya?ml$/i.test(p.file) && env.yaml) {
      try { env.yaml.load(stripped); } catch (e) { return { ok: false, reason: `去 BOM 后 YAML 仍非法: ${errMessage(e)}` }; }
    }
    return { ok: true };
  }

  if (rule === 'agent-repair') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, reason: `读取失败: ${r.error}` };
    const text = stripBom(r.buf.toString('utf8'));
    if (agentRepairApplied(text, p)) return { ok: true, noop: true, message: '当前内容已是代理修复后的结果' };
    const c = applyAgentRepairText(text, p);
    if (!c.ok) return { ok: false, reason: c.reason };
    if (!c.changed) return { ok: true, noop: true, message: '当前内容已是代理修复后的结果' };
    const post = checkAgentRepairPostcondition(env, p.file, c.text);
    if (!post.ok) return { ok: false, reason: post.reason };
    return { ok: true };
  }

  if (rule === 'link-host-package') {
    const target = hostPackageDir(p.hostRoot, p.pkg);
    if (!target) return { ok: false, reason: 'params.pkg 不是合法包名，或 hostRoot 缺失' };
    if (typeof p.link !== 'string' || !p.link) return { ok: false, reason: '缺少 params.link' };
    const hostPkgJson = path.join(target, 'package.json');
    if (!fs.existsSync(hostPkgJson)) return { ok: false, reason: `宿主没有该包: ${p.pkg}` };
    if (linkPointsTo(p.link, target)) return { ok: true, noop: true, message: '已存在指向宿主同名包的链接' };
    let st = null;
    try { st = fs.lstatSync(p.link); } catch { /* 不存在则可建 */ }
    if (st) return { ok: false, reason: '目标路径已存在且不是指向宿主的链接，拒绝覆盖' };
    return { ok: true };
  }

  if (rule === 'prune-compat-exemption') {
    if (typeof p.hostVersion !== 'string' || !p.hostVersion) return { ok: false, reason: '缺少 params.hostVersion' };
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, reason: j.reason };
    if (!j.value || typeof j.value !== 'object' || Array.isArray(j.value)) return { ok: false, reason: 'compatibility.json 顶层不是映射' };
    const stale = staleCompatKeys(j.value, p.hostVersion);
    if (stale.length === 0) return { ok: true, noop: true, message: '没有过期兼容豁免' };
    return { ok: true, before: Object.keys(j.value).length, stale: stale.length };
  }

  if (rule === 'add-compat-exemption') {
    if (typeof p.key !== 'string' || !p.key) return { ok: false, reason: '缺少 params.key' };
    if (typeof p.version !== 'string' || !p.version) return { ok: false, reason: '缺少 params.version' };
    let cur = {};
    if (fs.existsSync(p.file)) {
      const j = loadJsonFile(p.file);
      if (!j.ok) return { ok: false, reason: j.reason };
      if (!j.value || typeof j.value !== 'object' || Array.isArray(j.value)) return { ok: false, reason: 'compatibility.json 顶层不是映射' };
      cur = j.value;
    }
    const m = addCompatExemption(cur, p.key, p.version);
    if (!m.ok) return { ok: false, reason: m.reason };
    if (!m.changed) return { ok: true, noop: true, message: `${p.key} 已包含 ${p.version}` };
    return { ok: true };
  }

  if (rule === 'dedupe-bundles' || rule === 'remove-bundle-ref') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, reason: j.reason };
    const bundles = j.value && j.value.dsh && j.value.dsh.profile && j.value.dsh.profile.bundles;
    if (!Array.isArray(bundles)) return { ok: false, reason: 'dsh.profile.bundles 不是数组' };
    if (rule === 'dedupe-bundles') {
      const unique = [...new Set(bundles)];
      if (unique.length === bundles.length) return { ok: true, noop: true, message: 'bundles 已无重复条目' };
      return { ok: true, before: bundles.length, after: unique.length };
    }
    if (typeof p.bundle !== 'string' || !p.bundle) return { ok: false, reason: '缺少 bundle 名称' };
    if (!bundles.includes(p.bundle)) return { ok: true, noop: true, message: `${p.bundle} 已不在 bundles 中` };
    return { ok: true, before: bundles.length, after: bundles.length - bundles.filter((b) => b === p.bundle).length };
  }

  if (rule === 'restore-json-from-backup') {
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, reason: `备份不可读: ${b.error}` };
    try { parseJsonTolerant(b.buf.toString('utf8')); }
    catch (e) { return { ok: false, reason: `备份不是合法 JSON: ${errMessage(e)}` }; }
    const cur = readBuffer(p.file);
    if (cur.ok) {
      try { JSON.parse(stripBom(cur.buf.toString('utf8'))); return { ok: true, noop: true, message: '当前文件已是合法 JSON，无需恢复旧备份' }; }
      catch { /* 当前无效，可恢复 */ }
    }
    return { ok: true };
  }

  if (rule === 'restore-patch-from-backup') {
    if (!env.yaml) return { ok: false, reason: '宿主 js-yaml 不可用，无法校验补丁' };
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, reason: `备份不可读: ${b.error}` };
    try { validateYamlArray(env, b.buf.toString('utf8')); }
    catch (e) { return { ok: false, reason: `备份不是合法补丁数组: ${errMessage(e)}` }; }
    const cur = readBuffer(p.file);
    if (cur.ok) {
      try { validateYamlArray(env, cur.buf.toString('utf8')); return { ok: true, noop: true, message: '当前补丁已是合法 YAML，无需恢复旧备份' }; }
      catch { /* 当前无效，可恢复 */ }
    }
    return { ok: true };
  }

  if (rule === 'restore-text-from-backup') {
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, reason: `备份不可读: ${b.error}` };
    const bd = textDamageState(b.buf.toString('utf8'));
    if (bd.damaged || bd.empty) return { ok: false, reason: '备份本身也损坏/为空，拒绝用坏备份覆盖' };
    const cur = readBuffer(p.file);
    if (cur.ok) {
      const cd = textDamageState(cur.buf.toString('utf8'));
      if (!cd.damaged && !cd.empty) return { ok: true, noop: true, message: '当前文件没有损坏迹象，无需恢复' };
    }
    return { ok: true };
  }

  if (rule === 'disable-patch-row') {
    if (!env.yaml) return { ok: false, reason: '宿主 js-yaml 不可用，无法校验补丁' };
    if (typeof p.rowId !== 'string' || !p.rowId) return { ok: false, reason: '缺少 params.rowId' };
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, reason: `读取失败: ${r.error}` };
    let doc;
    try { doc = loadYamlDoc(env, r.buf.toString('utf8')); } catch (e) { return { ok: false, reason: `补丁当前无法解析: ${errMessage(e)}` }; }
    if (!Array.isArray(doc)) return { ok: false, reason: '补丁顶层不是数组' };
    const rows = flattenRows(doc);
    if (!rows.some((x) => x.id === p.rowId)) return { ok: true, noop: true, message: `补丁行 ${p.rowId} 已不存在` };
    const eff = effectiveRow(rows, p.rowId);
    if (eff && eff.disabled === true) return { ok: true, noop: true, message: `补丁行 ${p.rowId} 已被禁用` };
    return { ok: true };
  }

  if (rule === 'quarantine-skill' || rule === 'quarantine-preset') {
    let st = null;
    try { st = fs.lstatSync(p.file); } catch { return { ok: true, noop: true, message: '清单文件已不存在' }; }
    if (!st || st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: '目标不是普通清单文件，拒绝隔离' };
    return { ok: true };
  }

  if (rule === 'attach-runtime-payload') {
    if (typeof p.link !== 'string' || !p.link) return { ok: false, reason: '缺少 params.link' };
    if (typeof p.source !== 'string' || !p.source) return { ok: false, reason: '缺少 params.source' };
    const src = payloadComplete(p.source);
    if (!src.hasPnpm) return { ok: false, reason: `源目录没有 pnpm 入口: ${p.source}` };
    if (!src.hasNode) return { ok: false, reason: `源目录没有 node 依赖目录: ${p.source}` };
    let st = null;
    try { st = fs.lstatSync(p.link); } catch { /* 不存在则可建 */ }
    if (st) {
      if (payloadComplete(p.link).complete) return { ok: true, noop: true, message: 'payload 已就位，无需补建' };
      return { ok: false, reason: '目标路径已存在但不完整；本规则只补建缺失目标，替换需人工处理' };
    }
    return { ok: true };
  }

  if (rule === 'remove-broken-symlink') {
    let st = null;
    try { st = fs.lstatSync(p.link); } catch { return { ok: true, noop: true, message: '符号链接已不存在' }; }
    if (!st.isSymbolicLink()) return { ok: false, reason: '目标不是符号链接' };
    let target = null;
    try { target = fs.readlinkSync(p.link); } catch (e) { return { ok: false, reason: `读取链接失败: ${errMessage(e)}` }; }
    const resolved = path.resolve(path.dirname(p.link), target);
    if (fs.existsSync(resolved)) return { ok: true, noop: true, message: '符号链接目标已恢复，无需清理' };
    return { ok: true };
  }

  return { ok: false, reason: `未知修复规则: ${rule}` };
}

export function performAction(action, env) {
  const rule = action && action.rule;
  const p = (action && action.params) || {};

  if (rule === 'strip-bom') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `读取失败: ${r.error}` };
    if (!bufferHasBom(r.buf)) return { ok: true, message: '已无 BOM' };
    atomicWrite(p.file, r.buf.subarray(3));
    return { ok: true, message: '已移除 UTF-8 BOM' };
  }

  if (rule === 'agent-repair') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `读取失败: ${r.error}` };
    const hadBom = bufferHasBom(r.buf);
    const c = applyAgentRepairText(stripBom(r.buf.toString('utf8')), p);
    if (!c.ok) return { ok: false, message: c.reason };
    if (!c.changed) return { ok: true, message: '无变化' };
    const buf = Buffer.from(c.text, 'utf8');
    atomicWrite(p.file, hadBom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buf]) : buf);
    return { ok: true, message: `已按 LLM 代理修复写入（${Array.isArray(p.edits) ? `${p.edits.length} 处编辑` : '整文件内容'}）` };
  }

  if (rule === 'link-host-package') {
    const target = hostPackageDir(p.hostRoot, p.pkg);
    if (!target) return { ok: false, message: 'params.pkg 不是合法包名，或 hostRoot 缺失' };
    if (!fs.existsSync(path.join(target, 'package.json'))) return { ok: false, message: `宿主没有该包: ${p.pkg}` };
    try { fs.mkdirSync(path.dirname(p.link), { recursive: true }); } catch (e) { return { ok: false, message: `创建上级目录失败: ${errMessage(e)}` }; }
    try { fs.symlinkSync(target, p.link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { return { ok: false, message: `建链接失败: ${errMessage(e)}` }; }
    return { ok: true, message: `已建立 ${p.pkg} → 宿主同名包的目录链接` };
  }

  if (rule === 'prune-compat-exemption') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: j.reason };
    const stale = staleCompatKeys(j.value, p.hostVersion);
    if (stale.length === 0) return { ok: true, message: '无过期豁免' };
    for (const k of stale) delete j.value[k];
    writeJsonObject(p.file, j.value, j.text);
    return { ok: true, message: `已清理 ${stale.length} 条不含 ${p.hostVersion} 的旧豁免` };
  }

  if (rule === 'add-compat-exemption') {
    let cur = {}; let text = null;
    if (fs.existsSync(p.file)) {
      const j = loadJsonFile(p.file);
      if (!j.ok) return { ok: false, message: j.reason };
      if (!j.value || typeof j.value !== 'object' || Array.isArray(j.value)) return { ok: false, message: 'compatibility.json 顶层不是映射' };
      cur = j.value; text = j.text;
    }
    const m = addCompatExemption(cur, p.key, p.version);
    if (!m.ok) return { ok: false, message: m.reason };
    if (!m.changed) return { ok: true, message: `${p.key} 已包含 ${p.version}（无变化）` };
    writeJsonObject(p.file, m.map, text === null ? '' : text);
    return { ok: true, message: `已把 ${p.version} 写入 compatibility.json 的 ${p.key} 豁免清单` };
  }

  if (rule === 'dedupe-bundles') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: j.reason };
    const bundles = j.value && j.value.dsh && j.value.dsh.profile && j.value.dsh.profile.bundles;
    if (!Array.isArray(bundles)) return { ok: false, message: 'dsh.profile.bundles 不是数组' };
    const unique = [...new Set(bundles)];
    if (unique.length === bundles.length) return { ok: true, message: '无重复条目' };
    j.value.dsh.profile.bundles = unique;
    writeJsonObject(p.file, j.value, j.text);
    return { ok: true, message: `bundles ${bundles.length} → ${unique.length} 条（去重）` };
  }

  if (rule === 'remove-bundle-ref') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: j.reason };
    const bundles = j.value && j.value.dsh && j.value.dsh.profile && j.value.dsh.profile.bundles;
    if (!Array.isArray(bundles)) return { ok: false, message: 'dsh.profile.bundles 不是数组' };
    if (!bundles.includes(p.bundle)) return { ok: true, message: '条目已不存在' };
    const before = bundles.length;
    j.value.dsh.profile.bundles = bundles.filter((b) => b !== p.bundle);
    writeJsonObject(p.file, j.value, j.text);
    return { ok: true, message: `已从 bundles 移除 ${p.bundle}（${before} → ${before - bundles.filter((b) => b === p.bundle).length} 条）` };
  }

  if (rule === 'restore-json-from-backup') {
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, message: `备份不可读: ${b.error}` };
    atomicWrite(p.file, b.buf);
    return { ok: true, message: `已从备份 ${path.basename(p.backup)} 恢复` };
  }

  if (rule === 'restore-patch-from-backup') {
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, message: `备份不可读: ${b.error}` };
    atomicWrite(p.file, b.buf);
    return { ok: true, message: `已从备份 ${path.basename(p.backup)} 恢复补丁` };
  }

  if (rule === 'restore-text-from-backup') {
    const b = readBuffer(p.backup);
    if (!b.ok) return { ok: false, message: `备份不可读: ${b.error}` };
    atomicWrite(p.file, b.buf);
    return { ok: true, message: `已从备份 ${path.basename(p.backup)} 恢复 ${path.basename(p.file)}` };
  }

  if (rule === 'disable-patch-row') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `读取失败: ${r.error}` };
    // 预设文件（agent.cordis.yml）的解析器要求每个插件行都带 name；
    // 追加一条只有 id/disabled 的覆盖行会让整份预设 read-failed（names no plugin）。
    // 因此预设文件改为就地给原行加 disabled: true，保留 name 与其余字段。
    const hit = disablePatchRowText(p.file, r.buf.toString('utf8'), p.rowId);
    if (!hit.ok) return { ok: false, message: hit.reason };
    if (!hit.changed) return { ok: true, message: hit.message };
    atomicWrite(p.file, Buffer.from(hit.text, 'utf8'));
    return { ok: true, message: hit.message };
  }

  if (rule === 'quarantine-skill' || rule === 'quarantine-preset') {
    let st = null;
    try { st = fs.lstatSync(p.file); } catch { return { ok: true, message: '清单文件已不存在' }; }
    if (!st || st.isSymbolicLink() || !st.isFile()) return { ok: false, message: '目标不是普通清单文件，拒绝隔离' };
    fs.unlinkSync(p.file);
    return { ok: true, message: `${rule === 'quarantine-skill' ? '技能清单' : '预设清单'}已隔离（原件在备份区，回滚可恢复）` };
  }

  if (rule === 'attach-runtime-payload') {
    try { fs.mkdirSync(path.dirname(p.link), { recursive: true }); }
    catch (e) { return { ok: false, message: `创建上级目录失败: ${errMessage(e)}` }; }
    try { fs.symlinkSync(p.source, p.link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { return { ok: false, message: `建联接失败: ${errMessage(e)}` }; }
    return { ok: true, message: `已建立 runtime payload 联接 ${p.link} → ${p.source}` };
  }

  if (rule === 'remove-broken-symlink') {
    let st = null;
    try { st = fs.lstatSync(p.link); } catch { return { ok: true, message: '符号链接已不存在' }; }
    if (!st.isSymbolicLink()) return { ok: false, message: '目标不是符号链接' };
    removeSymlink(p.link);
    return { ok: true, message: '已移除悬空的技能符号链接/junction（回滚可重建）' };
  }

  return { ok: false, message: `未知修复规则: ${rule}` };
}

export function verifyAction(action, env) {
  const rule = action && action.rule;
  const p = (action && action.params) || {};
  if (rule === 'strip-bom') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    if (bufferHasBom(r.buf)) return { ok: false, message: '验证失败: BOM 仍存在' };
    if (/\.json$/i.test(p.file)) {
      try { JSON.parse(r.buf.toString('utf8')); } catch (e) { return { ok: false, message: `验证失败: JSON 解析仍报错 ${errMessage(e)}` }; }
    }
    return { ok: true, message: '验证通过: 无 BOM' };
  }
  if (rule === 'agent-repair') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    const text = stripBom(r.buf.toString('utf8'));
    if (agentRepairApplied(text, p)) return { ok: true, message: '验证通过: LLM 代理修复已生效' };
    return { ok: false, message: '验证失败: LLM 代理修复未生效' };
  }

  if (rule === 'link-host-package') {
    const target = hostPackageDir(p.hostRoot, p.pkg);
    if (!target) return { ok: false, message: '验证失败: params 不合法' };
    if (!linkPointsTo(p.link, target)) return { ok: false, message: '验证失败: 链接未建立或指向不符' };
    let name = null;
    try { name = JSON.parse(fs.readFileSync(path.join(p.link, 'package.json'), 'utf8')).name; } catch { /* ignore */ }
    if (name !== p.pkg) return { ok: false, message: `验证失败: 链接到位的包名是 ${name || '(读不到)'}，期望 ${p.pkg}` };
    return { ok: true, message: `验证通过: ${p.pkg} 已可从 profile 解析` };
  }

  if (rule === 'prune-compat-exemption') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: `验证失败: ${j.reason}` };
    const stale = staleCompatKeys(j.value, p.hostVersion);
    if (stale.length > 0) return { ok: false, message: `验证失败: 仍有 ${stale.length} 条过期豁免` };
    return { ok: true, message: '验证通过: 无过期豁免且 JSON 可解析' };
  }

  if (rule === 'add-compat-exemption') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: `验证失败: ${j.reason}` };
    const list = j.value && j.value[p.key];
    if (!Array.isArray(list) || !list.includes(p.version)) return { ok: false, message: `验证失败: ${p.key} 的豁免清单未包含 ${p.version}` };
    return { ok: true, message: `验证通过: ${p.key} 已豁免 ${p.version}（宿主需重启/重载后才认）` };
  }

  if (rule === 'restore-text-from-backup') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    const d = textDamageState(r.buf.toString('utf8'));
    if (d.damaged) return { ok: false, message: '验证失败: 文件仍有 NUL/U+FFFD 损坏' };
    if (d.empty) return { ok: false, message: '验证失败: 文件为空' };
    return { ok: true, message: '验证通过: 内容已恢复且无编码损坏' };
  }

  if (rule === 'dedupe-bundles' || rule === 'remove-bundle-ref') {
    const j = loadJsonFile(p.file);
    if (!j.ok) return { ok: false, message: `验证失败: ${j.reason}` };
    const bundles = j.value && j.value.dsh && j.value.dsh.profile && j.value.dsh.profile.bundles;
    if (!Array.isArray(bundles)) return { ok: false, message: '验证失败: bundles 结构损坏' };
    if (rule === 'dedupe-bundles') {
      if (new Set(bundles).size !== bundles.length) return { ok: false, message: '验证失败: 仍有重复条目' };
      return { ok: true, message: '验证通过: bundles 已唯一' };
    }
    if (bundles.includes(p.bundle)) return { ok: false, message: `验证失败: ${p.bundle} 仍在 bundles 中` };
    return { ok: true, message: `验证通过: ${p.bundle} 已从 bundles 移除` };
  }
  if (rule === 'restore-json-from-backup') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    try { JSON.parse(stripBom(r.buf.toString('utf8'))); }
    catch (e) { return { ok: false, message: `验证失败: 恢复后 JSON 仍非法 ${errMessage(e)}` }; }
    return { ok: true, message: '验证通过: JSON 可解析' };
  }
  if (rule === 'restore-patch-from-backup') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    try { validateYamlArray(env, r.buf.toString('utf8')); }
    catch (e) { return { ok: false, message: `验证失败: 恢复后补丁仍非法 ${errMessage(e)}` }; }
    return { ok: true, message: '验证通过: YAML 数组可解析' };
  }
  if (rule === 'disable-patch-row') {
    const r = readBuffer(p.file);
    if (!r.ok) return { ok: false, message: `验证读取失败: ${r.error}` };
    let doc;
    try { doc = loadYamlDoc(env, r.buf.toString('utf8')); } catch (e) { return { ok: false, message: `验证失败: 补丁不可解析 ${errMessage(e)}` }; }
    const rows = flattenRows(doc);
    if (!rows.some((x) => x.id === p.rowId)) return { ok: false, message: `验证失败: 找不到 ${p.rowId}` };
    const eff = effectiveRow(rows, p.rowId);
    if (!eff || eff.disabled !== true) return { ok: false, message: `验证失败: ${p.rowId} 未处于 disabled` };
    return { ok: true, message: `验证通过: ${p.rowId} 已禁用（loader 生效需重载 profile）` };
  }
  if (rule === 'quarantine-skill' || rule === 'quarantine-preset') {
    try { fs.lstatSync(p.file); return { ok: false, message: '验证失败: 清单文件仍存在' }; }
    catch (e) { if (e && e.code === 'ENOENT') return { ok: true, message: '验证通过: 清单已移出发现目录' }; return { ok: false, message: `验证失败: ${errMessage(e)}` }; }
  }
  if (rule === 'attach-runtime-payload') {
    if (!linkPointsTo(p.link, p.source)) return { ok: false, message: '验证失败: 联接未建立或指向不符' };
    const after = payloadComplete(p.link);
    if (!after.hasPnpm) return { ok: false, message: '验证失败: 通过联接仍找不到 pnpm 入口' };
    if (!after.hasNode) return { ok: false, message: '验证失败: 通过联接仍找不到 node 依赖目录' };
    return { ok: true, message: '验证通过: payload 可经联接读取（pnpm + node 均在）' };
  }

  if (rule === 'remove-broken-symlink') {
    try { fs.lstatSync(p.link); return { ok: false, message: '验证失败: 悬空链接仍存在' }; }
    catch (e) { if (e && e.code === 'ENOENT') return { ok: true, message: '验证通过: 悬空链接已清理' }; return { ok: false, message: `验证失败: ${errMessage(e)}` }; }
  }
  return { ok: false, message: `未知修复规则: ${rule}` };
}

export function validateActionObject(action) {
  if (!action || typeof action !== 'object') return { ok: false, reason: 'action 不是对象' };
  if (!RULE_META[action.rule]) return { ok: false, reason: `不支持的动作规则: ${action.rule}` };
  const p = action.params || {};
  const needFile = ['strip-bom', 'dedupe-bundles', 'remove-bundle-ref', 'restore-json-from-backup', 'restore-patch-from-backup', 'restore-text-from-backup', 'disable-patch-row', 'quarantine-skill', 'quarantine-preset', 'agent-repair'];
  if (needFile.includes(action.rule) && (typeof p.file !== 'string' || !p.file)) return { ok: false, reason: '缺少 params.file' };
  if (action.rule === 'prune-compat-exemption' && (typeof p.file !== 'string' || !p.file)) return { ok: false, reason: '缺少 params.file' };
  if (action.rule === 'add-compat-exemption' && (typeof p.file !== 'string' || !p.file || typeof p.key !== 'string' || !p.key || typeof p.version !== 'string' || !p.version)) return { ok: false, reason: '缺少 params.file / params.key / params.version' };
  if (action.rule === 'link-host-package' && (typeof p.link !== 'string' || !p.link || typeof p.pkg !== 'string' || !p.pkg)) return { ok: false, reason: '缺少 params.link 或 params.pkg' };
  if (action.rule === 'remove-bundle-ref' && (typeof p.bundle !== 'string' || !p.bundle)) return { ok: false, reason: '缺少 params.bundle' };
  if (action.rule === 'disable-patch-row' && (typeof p.rowId !== 'string' || !p.rowId)) return { ok: false, reason: '缺少 params.rowId' };
  if (action.rule === 'remove-broken-symlink' && (typeof p.link !== 'string' || !p.link)) return { ok: false, reason: '缺少 params.link' };
  if (action.rule === 'attach-runtime-payload' && (typeof p.link !== 'string' || !p.link || typeof p.source !== 'string' || !p.source)) return { ok: false, reason: '缺少 params.link 或 params.source' };
  if (['restore-json-from-backup', 'restore-patch-from-backup', 'restore-text-from-backup'].includes(action.rule) && (typeof p.backup !== 'string' || !p.backup)) return { ok: false, reason: '缺少 params.backup' };
  return { ok: true };
}
