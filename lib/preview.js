/**
 * 只读执行前预览：按各修复规则的落盘语义在内存里模拟 after 状态，生成 unified diff。
 * 不写任何被审计文件、不修改计划或状态、不调用 LLM/子进程；读取失败或超限时退化为结构化摘要。
 * 与 executors.js 共用 disablePatchRowText / formatJsonObject / applyAgentRepairText，保证预览结果与真实落盘一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bufferHasBom, errMessage, readBuffer, sha256, stripBom } from './util.js';
import {
  addCompatExemption, applyAgentRepairText, agentRepairApplied, disablePatchRowText, formatJsonObject, staleCompatKeys,
} from './executors.js';

export const PREVIEW_DEFAULTS = {
  maxChars: 24000,
  perActionMaxChars: 6000,
  contextLines: 2,
  maxDiffLines: 1500,
  maxInputBytes: 2 * 1024 * 1024,
};
const SMALL_DIFF_PRODUCT = 1000000;

function clampInt(value, def, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
}

function splitLines(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function metaOf(buf) {
  if (buf === null || buf === undefined) return { exists: false, bytes: 0, sha256: null, lines: 0 };
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return { exists: true, bytes: b.length, sha256: sha256(b), lines: splitLines(stripBom(b.toString('utf8'))).length };
}

function capText(text, cap) {
  if (text.length <= cap) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, cap)), truncated: true };
}

function lcsOps(a, b) {
  const n = a.length; const m = b.length; const width = m + 1;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const ops = [];
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', text: a[i] }); i += 1; j += 1; }
    else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) { ops.push({ t: '-', text: a[i] }); i += 1; }
    else { ops.push({ t: '+', text: b[j] }); j += 1; }
  }
  while (i < n) { ops.push({ t: '-', text: a[i] }); i += 1; }
  while (j < m) { ops.push({ t: '+', text: b[j] }); j += 1; }
  return ops;
}

function buildOps(beforeText, afterText) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  let midOps;
  if (midA.length === 0) midOps = midB.map((text) => ({ t: '+', text }));
  else if (midB.length === 0) midOps = midA.map((text) => ({ t: '-', text }));
  else if (midA.length * midB.length <= SMALL_DIFF_PRODUCT) midOps = lcsOps(midA, midB);
  else midOps = [...midA.map((text) => ({ t: '-', text })), ...midB.map((text) => ({ t: '+', text }))];
  return [
    ...a.slice(0, pre).map((text) => ({ t: ' ', text })),
    ...midOps,
    ...a.slice(a.length - suf).map((text) => ({ t: ' ', text })),
  ];
}

/**
 * 纯函数行级 unified diff：先剥公共前后缀，中间用 LCS（中间块过大时退化为整块替换），
 * 按上下文合并 hunk，行数与字符数都有上限。返回 { text, added, removed, changed, truncated, lines, onlyLineEndingOrTrailingDifference }。
 */
export function buildUnifiedDiff(beforeText, afterText, opts = {}) {
  const ctx = clampInt(opts.contextLines, PREVIEW_DEFAULTS.contextLines, 0, 10);
  const maxLines = clampInt(opts.maxDiffLines, PREVIEW_DEFAULTS.maxDiffLines, 10, 20000);
  const ops = buildOps(beforeText, afterText);
  let added = 0; let removed = 0;
  for (const op of ops) { if (op.t === '+') added += 1; else if (op.t === '-') removed += 1; }
  if (added === 0 && removed === 0) {
    return { text: '', added: 0, removed: 0, changed: false, truncated: false, lines: 0, onlyLineEndingOrTrailingDifference: String(beforeText ?? '') !== String(afterText ?? '') };
  }
  let o = 1; let n = 1;
  const ann = ops.map((op) => {
    const rec = { t: op.t, text: op.text, o, n };
    if (op.t === ' ') { o += 1; n += 1; } else if (op.t === '-') { o += 1; } else { n += 1; }
    return rec;
  });
  const changedIdx = [];
  for (let i = 0; i < ann.length; i += 1) if (ann[i].t !== ' ') changedIdx.push(i);
  const groups = [];
  let gs = changedIdx[0]; let ge = changedIdx[0];
  for (let k = 1; k < changedIdx.length; k += 1) {
    const idx = changedIdx[k];
    if (idx - ge <= 2 * ctx + 1) ge = idx;
    else { groups.push([gs, ge]); gs = idx; ge = idx; }
  }
  groups.push([gs, ge]);
  const out = []; let lines = 0; let truncated = false;
  for (const [start, end] of groups) {
    const from = Math.max(0, start - ctx);
    const to = Math.min(ann.length - 1, end + ctx);
    const seg = ann.slice(from, to + 1);
    const oldCount = seg.filter((r) => r.t !== '+').length;
    const newCount = seg.filter((r) => r.t !== '-').length;
    const need = 1 + seg.length;
    if (lines + need > maxLines) { truncated = true; break; }
    out.push(`@@ -${seg[0].o},${oldCount} +${seg[0].n},${newCount} @@`);
    for (const r of seg) out.push(`${r.t}${r.text}`);
    lines += need;
  }
  if (truncated) out.push('...（diff 行数超限，已截断）');
  return { text: out.join('\n'), added, removed, changed: true, truncated, lines, onlyLineEndingOrTrailingDifference: false };
}

function readTextFile(file) {
  if (typeof file !== 'string' || !file) return { ok: false, missing: false, reason: '缺少目标文件路径' };
  let lst;
  try { lst = fs.lstatSync(file); } catch (e) { return { ok: false, missing: true, reason: `目标不存在: ${errMessage(e)}` }; }
  if (lst.isSymbolicLink()) return { ok: false, missing: false, reason: '目标是符号链接，按链接动作处理' };
  if (!lst.isFile()) return { ok: false, missing: false, reason: '目标不是普通文件' };
  if (lst.size > PREVIEW_DEFAULTS.maxInputBytes) return { ok: false, missing: false, reason: `文件超过预览上限 ${PREVIEW_DEFAULTS.maxInputBytes} 字节` };
  const r = readBuffer(file);
  if (!r.ok) return { ok: false, missing: false, reason: r.error };
  const text = r.buf.toString('utf8');
  return { ok: true, buf: r.buf, hadBom: bufferHasBom(r.buf), text, stripped: stripBom(text) };
}

const MISSING_META = { exists: false, bytes: 0, sha256: null, lines: 0 };
const NO_DIFF_EXTRA = { diff: '', diffTruncated: false, addedLines: 0, removedLines: 0, diffChars: 0 };

/** 只读预览单个修复动作；永远返回对象，不抛异常、不写盘。 */
export function previewAction(action, env, opts = {}) {
  const cap = clampInt(opts.perActionMaxChars, PREVIEW_DEFAULTS.perActionMaxChars, 200, 60000);
  const rule = String((action && action.rule) || '');
  const p = (action && action.params) || {};
  const base = {
    id: (action && action.id) || null, rule, risk: (action && action.risk) || null,
    source: (action && action.source) || null, title: (action && action.title) || null, target: (action && action.target) || null,
  };
  const done = (r) => ({ ...base, ...r });
  const unavailable = (reason) => done({ previewable: false, kind: 'none', noop: false, summary: reason, before: null, after: null, ...NO_DIFF_EXTRA, notes: [reason] });
  const finish = ({ kind, summary, before, after, beforeText, afterText, notes = [], noop = false, extra = {} }) => {
    let info = { text: '', added: 0, removed: 0, truncated: false, onlyLineEndingOrTrailingDifference: false };
    if (typeof beforeText === 'string' && typeof afterText === 'string') {
      info = buildUnifiedDiff(beforeText, afterText, { contextLines: opts.contextLines, maxDiffLines: opts.maxDiffLines });
    }
    const cut = capText(info.text, cap);
    const allNotes = [...notes];
    if (info.onlyLineEndingOrTrailingDifference) allNotes.push('行内容相同，仅换行符/文件末尾换行/字节序标记等非行内容有差异');
    return done({
      previewable: true, kind, noop: !!noop, summary,
      before: before || metaOf(beforeText), after: after || metaOf(afterText),
      diff: cut.text, diffTruncated: !!(info.truncated || cut.truncated),
      addedLines: info.added, removedLines: info.removed, diffChars: cut.text.length,
      notes: allNotes, ...extra,
    });
  };

  if (rule === 'strip-bom') {
    const f = readTextFile(p.file);
    if (!f.ok) return unavailable(f.reason);
    if (!f.hadBom) {
      return finish({ kind: 'text', summary: '文件已无 UTF-8 BOM（执行将为 noop）', before: metaOf(f.buf), after: metaOf(f.buf), beforeText: f.stripped, afterText: f.stripped, noop: true, notes: ['当前无 BOM'] });
    }
    const afterBuf = f.buf.subarray(3);
    return finish({
      kind: 'text', summary: `移除 UTF-8 BOM（${f.buf.length} → ${afterBuf.length} 字节，-${f.buf.length - afterBuf.length}）`,
      before: metaOf(f.buf), after: metaOf(afterBuf), beforeText: f.stripped, afterText: afterBuf.toString('utf8'),
      notes: ['仅移除 3 字节 BOM，其余字节不变'],
    });
  }

  if (rule === 'dedupe-bundles' || rule === 'remove-bundle-ref' || rule === 'prune-compat-exemption' || rule === 'add-compat-exemption') {
    let f = readTextFile(p.file);
    let missingCompat = false;
    if (rule === 'add-compat-exemption' && !f.ok && f.missing) {
      missingCompat = true;
      f = { ok: true, buf: Buffer.alloc(0), hadBom: false, text: '', stripped: '' };
    } else if (!f.ok) return unavailable(f.reason);
    let obj;
    if (missingCompat) obj = {};
    else { try { obj = JSON.parse(f.stripped); } catch (e) { return unavailable(`当前文件不是合法 JSON: ${errMessage(e)}`); } }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return unavailable('JSON 顶层不是对象');
    let summary = ''; let changed = false;
    if (rule === 'dedupe-bundles') {
      const bundles = obj && obj.dsh && obj.dsh.profile && obj.dsh.profile.bundles;
      if (!Array.isArray(bundles)) return unavailable('dsh.profile.bundles 不是数组');
      const unique = [...new Set(bundles)];
      if (unique.length === bundles.length) summary = 'bundles 已无重复条目（执行将为 noop）';
      else { obj.dsh.profile.bundles = unique; changed = true; summary = `bundles 去重：${bundles.length} → ${unique.length} 条（-${bundles.length - unique.length}）`; }
    } else if (rule === 'remove-bundle-ref') {
      const bundles = obj && obj.dsh && obj.dsh.profile && obj.dsh.profile.bundles;
      if (!Array.isArray(bundles)) return unavailable('dsh.profile.bundles 不是数组');
      if (typeof p.bundle !== 'string' || !p.bundle) return unavailable('缺少 params.bundle');
      if (!bundles.includes(p.bundle)) summary = `${p.bundle} 已不在 bundles 中（执行将为 noop）`;
      else {
        const rest = bundles.filter((x) => x !== p.bundle);
        const removed = bundles.length - rest.length;
        obj.dsh.profile.bundles = rest; changed = true;
        summary = `移除 ${p.bundle}：${bundles.length} → ${rest.length} 条（-${removed}）`;
      }
    } else if (rule === 'add-compat-exemption') {
      const m = addCompatExemption(obj, p.key, p.version);
      if (!m.ok) return unavailable(m.reason);
      if (!m.changed) summary = `${p.key} 已包含 ${p.version}（执行将为 noop）`;
      else { obj = m.map; changed = true; summary = `为 ${p.key} 增加宿主版本豁免 ${p.version}（共 ${m.list.length} 个版本）`; }
    } else {
      if (typeof p.hostVersion !== 'string' || !p.hostVersion) return unavailable('缺少 params.hostVersion');
      const stale = staleCompatKeys(obj, p.hostVersion);
      if (stale.length === 0) summary = `没有不含 ${p.hostVersion} 的过期豁免（执行将为 noop）`;
      else {
        for (const k of stale) delete obj[k];
        changed = true;
        summary = `清理 ${stale.length} 条不含 ${p.hostVersion} 的旧豁免：${stale.slice(0, 5).join('、')}${stale.length > 5 ? '…' : ''}`;
      }
    }
    const afterText = changed ? formatJsonObject(obj, f.stripped) : f.stripped;
    return finish({
      kind: 'json', summary, before: metaOf(missingCompat ? null : f.buf), after: metaOf(changed ? afterText : f.buf),
      beforeText: f.stripped, afterText, noop: !changed,
      notes: missingCompat ? ['compatibility.json 不存在，将新建'] : (f.hadBom ? ['注意：该规则按现有实现重写 JSON 时不保留 BOM'] : []),
    });
  }

  if (rule === 'disable-patch-row') {
    const f = readTextFile(p.file);
    if (!f.ok) return unavailable(f.reason);
    if (typeof p.rowId !== 'string' || !p.rowId) return unavailable('缺少 params.rowId');
    let hit;
    try { hit = disablePatchRowText(p.file, f.text, p.rowId); } catch (e) { return unavailable(`模拟失败: ${errMessage(e)}`); }
    if (!hit.ok) return unavailable(hit.reason || '无法模拟该行的禁用结果');
    const afterText = stripBom(hit.text);
    const isPreset = hit.message.includes('就地禁用');
    return finish({
      kind: 'text', summary: hit.changed ? hit.message : `${isPreset ? '预设行' : '补丁行'} ${p.rowId} 已是 disabled（执行将为 noop）`,
      before: metaOf(f.buf), after: metaOf(hit.changed ? Buffer.from(hit.text, 'utf8') : f.buf),
      beforeText: f.stripped, afterText, noop: !hit.changed,
      notes: [isPreset ? '预设文件：在原行就地加 disabled: true（保留 name）' : '补丁文件：末尾追加覆盖行（保留原行与注释）'],
    });
  }

  if (rule === 'agent-repair') {
    const f = readTextFile(p.file);
    if (!f.ok) return unavailable(f.reason);
    if (f.buf.includes(0)) return unavailable('目标含 NUL 字节（二进制），不生成文本 diff');
    let applied = false;
    try { applied = agentRepairApplied(f.stripped, p); } catch { applied = false; }
    let afterStripped; let message;
    if (applied) {
      afterStripped = f.stripped;
      message = '当前内容已是代理修复后的结果（执行将为 noop）';
    } else {
      const c = applyAgentRepairText(f.stripped, p);
      if (!c.ok) return unavailable(c.reason || 'agent-repair 参数无法应用');
      afterStripped = c.text;
      if (!c.changed) { message = '应用后内容无变化（执行将为 noop）'; applied = true; }
      else message = `LLM 代理修复：${Array.isArray(p.edits) ? `${p.edits.length} 处精确替换` : '整文件内容重写'}（${Buffer.byteLength(f.stripped, 'utf8')} → ${Buffer.byteLength(afterStripped, 'utf8')} 字节）`;
    }
    let afterBuf = Buffer.from(afterStripped, 'utf8');
    if (f.hadBom) afterBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), afterBuf]);
    return finish({
      kind: 'text', summary: message, before: metaOf(f.buf), after: metaOf(afterBuf),
      beforeText: f.stripped, afterText: afterStripped, noop: applied,
      notes: f.hadBom ? ['文件原有 UTF-8 BOM，执行后保留'] : [],
    });
  }

  if (rule === 'restore-json-from-backup' || rule === 'restore-patch-from-backup' || rule === 'restore-text-from-backup') {
    if (typeof p.backup !== 'string' || !p.backup) return unavailable('缺少 params.backup');
    const bak = readTextFile(p.backup);
    if (!bak.ok) return unavailable(`备份不可读: ${bak.reason}`);
    const cur = readTextFile(p.file);
    if (!cur.ok && !cur.missing) return unavailable(`当前文件不可读: ${cur.reason}`);
    const kind = rule === 'restore-json-from-backup' ? 'json' : rule === 'restore-patch-from-backup' ? 'yaml' : 'text';
    return finish({
      kind, summary: `用备份 ${path.basename(p.backup)} 恢复：${cur.ok ? `${cur.buf.length} 字节` : '当前文件不存在'} → ${bak.buf.length} 字节`,
      before: cur.ok ? metaOf(cur.buf) : MISSING_META, after: metaOf(bak.buf),
      beforeText: cur.ok ? cur.stripped : '', afterText: bak.stripped,
      notes: cur.ok ? [] : ['当前目标文件不存在，执行将新建该文件'],
    });
  }

  if (rule === 'quarantine-skill' || rule === 'quarantine-preset') {
    const f = readTextFile(p.file);
    if (!f.ok) {
      if (f.missing) {
        return done({
          previewable: true, kind: 'structural', noop: true, summary: '清单文件已不存在（执行将为 noop）',
          before: MISSING_META, after: MISSING_META, ...NO_DIFF_EXTRA, notes: [],
        });
      }
      return unavailable(f.reason);
    }
    const label = rule === 'quarantine-skill' ? '技能' : '预设';
    const notes = ['删除前 service.execute 会先备份原文件，回滚可恢复'];
    if (f.buf.includes(0)) {
      return done({
        previewable: true, kind: 'structural', noop: false, summary: `隔离${label}清单：移出发现目录（${f.buf.length} 字节，二进制不做文本 diff）`,
        before: metaOf(f.buf), after: MISSING_META, ...NO_DIFF_EXTRA, notes,
      });
    }
    return finish({
      kind: 'structural', summary: `隔离${label}清单：移出发现目录（${f.buf.length} 字节；原件先备份到 backups/<planId>，回滚可恢复）`,
      before: metaOf(f.buf), after: MISSING_META, beforeText: f.stripped, afterText: '', notes,
    });
  }

  if (rule === 'link-host-package') {
    if (typeof p.link !== 'string' || !p.link || typeof p.hostRoot !== 'string' || !p.hostRoot || typeof p.pkg !== 'string' || !p.pkg) return unavailable('缺少 params.link / params.pkg / params.hostRoot');
    const target = path.join(p.hostRoot, 'node_modules', ...p.pkg.split('/'));
    let lst = null;
    try { lst = fs.lstatSync(p.link); } catch { /* missing */ }
    const before = lst ? { exists: true, kind: lst.isSymbolicLink() ? 'symlink' : 'path', bytes: 0, sha256: null, lines: 0 } : MISSING_META;
    const after = { exists: true, kind: 'dir-link', path: p.link, target };
    let already = false;
    if (lst && lst.isSymbolicLink()) {
      try { already = path.resolve(path.dirname(p.link), fs.readlinkSync(p.link)) === path.resolve(target); } catch { already = false; }
    }
    if (already) return done({ previewable: true, kind: 'link', noop: true, summary: `已存在指向 ${p.pkg} 宿主包的链接（执行将为 noop）`, before, after, ...NO_DIFF_EXTRA, notes: [] });
    if (lst) return unavailable('目标路径已存在且不是指向宿主的链接（执行会被 preflight 拒绝）');
    return done({ previewable: true, kind: 'link', noop: false, summary: `建立目录链接：${p.link} → ${target}（${p.pkg}）`, before, after, ...NO_DIFF_EXTRA, notes: ['结构性变更，无文本 diff'] });
  }

  if (rule === 'attach-runtime-payload') {
    if (typeof p.link !== 'string' || !p.link || typeof p.source !== 'string' || !p.source) return unavailable('缺少 params.link 或 params.source');
    let lst = null;
    try { lst = fs.lstatSync(p.link); } catch { /* missing */ }
    const before = lst ? { exists: true, kind: lst.isSymbolicLink() ? 'symlink' : 'path', bytes: 0, sha256: null, lines: 0 } : MISSING_META;
    if (lst) {
      return done({ previewable: true, kind: 'link', noop: true, summary: '目标路径已存在（runtime payload 完整时执行 noop；不完整目录的替换需人工处理）', before, after: before, ...NO_DIFF_EXTRA, notes: ['若目录不完整，preflight 会拒绝替换'] });
    }
    return done({
      previewable: true, kind: 'link', noop: false, summary: `建立 runtime payload 目录联接：${p.link} → ${p.source}`,
      before, after: { exists: true, kind: 'junction', path: p.link, target: p.source }, ...NO_DIFF_EXTRA, notes: ['结构性变更，无文本 diff'],
    });
  }

  if (rule === 'remove-broken-symlink') {
    if (typeof p.link !== 'string' || !p.link) return unavailable('缺少 params.link');
    let lst = null;
    try { lst = fs.lstatSync(p.link); } catch { /* missing */ }
    if (!lst) return done({ previewable: true, kind: 'link', noop: true, summary: '符号链接已不存在（执行将为 noop）', before: MISSING_META, after: MISSING_META, ...NO_DIFF_EXTRA, notes: [] });
    if (!lst.isSymbolicLink()) return unavailable('目标不是符号链接（执行会被 preflight 拒绝）');
    let target = '';
    try { target = fs.readlinkSync(p.link); } catch (e) { return unavailable(`读取链接失败: ${errMessage(e)}`); }
    let targetExists = false;
    try { targetExists = fs.existsSync(path.resolve(path.dirname(p.link), target)); } catch { targetExists = false; }
    const before = { exists: true, kind: 'symlink', target, bytes: 0, sha256: null, lines: 0 };
    if (targetExists) return done({ previewable: true, kind: 'link', noop: true, summary: '符号链接目标已恢复（执行将为 noop）', before, after: before, ...NO_DIFF_EXTRA, notes: [] });
    return done({ previewable: true, kind: 'link', noop: false, summary: `删除悬空链接：${p.link} → ${target}`, before, after: MISSING_META, ...NO_DIFF_EXTRA, notes: ['结构性变更，无文本 diff'] });
  }

  return unavailable(`未知修复规则，无法预览: ${rule || '(空)'}`);
}

/** 只读预览整份计划：按 maxChars 总预算与 perActionMaxChars 单动作预算生成报告；绝不修改 plan。 */
export function previewPlan(plan, env, opts = {}) {
  if (!plan || typeof plan !== 'object') return { ok: false, error: '缺少计划对象' };
  const maxChars = clampInt(opts.maxChars, PREVIEW_DEFAULTS.maxChars, 1000, 200000);
  const perActionMaxChars = clampInt(opts.perActionMaxChars, Math.min(PREVIEW_DEFAULTS.perActionMaxChars, maxChars), 200, 60000);
  const actions = Array.isArray(plan.actions) ? plan.actions : [];
  const approved = new Set(Array.isArray(plan.approved) ? plan.approved : []);
  const rejected = new Set(Array.isArray(plan.rejected) ? plan.rejected : []);
  let remaining = maxChars;
  const outActions = [];
  const totals = { actions: actions.length, previewed: 0, unavailable: 0, wouldChange: 0, noop: 0, addedLines: 0, removedLines: 0, diffChars: 0, truncated: 0 };
  for (const a of actions) {
    const res = plan.results && plan.results[a.id];
    const status = res && res.status ? res.status : approved.has(a.id) ? 'approved' : rejected.has(a.id) ? 'rejected' : 'pending';
    let r;
    try { r = previewAction(a, env, { perActionMaxChars, contextLines: opts.contextLines, maxDiffLines: opts.maxDiffLines }); }
    catch (e) {
      r = {
        id: a.id || null, rule: a.rule || null, risk: a.risk || null, source: a.source || null, title: a.title || null, target: a.target || null,
        previewable: false, kind: 'none', noop: false, summary: `预览异常: ${errMessage(e)}`, before: null, after: null, ...NO_DIFF_EXTRA, notes: [],
      };
    }
    let diff = typeof r.diff === 'string' ? r.diff : '';
    const preTruncated = !!r.diffTruncated;
    let cutByTotal = false;
    if (diff.length > remaining) { diff = diff.slice(0, Math.max(0, remaining)); cutByTotal = true; }
    remaining -= diff.length;
    const truncated = preTruncated || cutByTotal;
    const item = { ...r, status, diff, diffChars: diff.length, diffTruncated: truncated };
    if (cutByTotal) item.budgetCut = true;
    if (!item.previewable) totals.unavailable += 1;
    else {
      totals.previewed += 1;
      if (item.noop) totals.noop += 1; else totals.wouldChange += 1;
    }
    totals.addedLines += item.addedLines || 0;
    totals.removedLines += item.removedLines || 0;
    totals.diffChars += diff.length;
    if (truncated) totals.truncated += 1;
    outActions.push(item);
  }
  return {
    ok: true, readOnly: true,
    planId: plan.planId || null, planStatus: plan.status || null, profile: plan.profile || null, auditId: plan.auditId || null, createdAt: plan.createdAt || null,
    limits: {
      maxChars, perActionMaxChars, remainingChars: remaining,
      contextLines: clampInt(opts.contextLines, PREVIEW_DEFAULTS.contextLines, 0, 10),
      maxDiffLines: clampInt(opts.maxDiffLines, PREVIEW_DEFAULTS.maxDiffLines, 10, 20000),
    },
    totals, actions: outActions,
  };
}
