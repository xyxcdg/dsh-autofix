/**
 * v1.9 plan-preview 离线自测：只操作 os.tmpdir() 下的临时目录；不启用 watcher、不触碰真实 DSH_HOME/profile/生产状态。
 * 运行：node test/preview.mjs（也可用 ELECTRON_RUN_AS_NODE=1 的宿主 Node 执行）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createService } from '../lib/service.js';
import { toolDefinitions } from '../lib/tools.js';
import { createHandler, AUTOFIX_ROUTES } from '../lib/http.js';
import { previewAction, previewPlan, buildUnifiedDiff, PREVIEW_DEFAULTS } from '../lib/preview.js';
import { performAction, removeSymlink } from '../lib/executors.js';
import { VERSION } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.dirname(HERE);
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.capabilities.json'), 'utf8'));
const BOM = Buffer.from([0xEF, 0xBB, 0xBF]);
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const shaFile = (f) => sha(fs.readFileSync(f));
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
function snapshotDir(root) {
  const out = [];
  const walk = (dir2) => {
    for (const ent of fs.readdirSync(dir2, { withFileTypes: true })) {
      const full = path.join(dir2, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(path.relative(root, full) + '|' + shaFile(full));
    }
  };
  walk(root);
  out.sort();
  return out;
}
function treeHash(root) {
  const rows = snapshotDir(root);
  return sha(rows.join('\n')) + '|files=' + rows.length;
}

// —— 生产数据哈希基线：插件源码目录 + 真实 DSH_HOME 的关键状态/配置（测试全程不得改变） ——
const realDshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const prodTargets = [
  path.join(realDshHome, 'dsh-autofix', 'state.json'),
  path.join(realDshHome, 'profiles', 'desktop', 'package.json'),
  path.join(realDshHome, 'cordis.patch.yml'),
  path.join(realDshHome, 'prompt-inject.md'),
];
function productionSnapshot() {
  const o = { pluginTree: treeHash(PLUGIN_DIR) };
  for (const f of prodTargets) o[f] = fs.existsSync(f) ? shaFile(f) : 'MISSING';
  return o;
}
const prodBefore = productionSnapshot();

// —— 环境隔离：清掉可能把默认路径指回真实 DSH 的 env 变量，所有服务显式 overrides 到 tmp ——
const ENV_KEYS = ['DSH_AUTOFIX_HOME', 'DSH_HOME', 'DSH_AUTOFIX_DSH_ROOT', 'DSH_INSTALL_DIR', 'DSH_DESKTOP_INSTALL', 'DSH_PRIMARY_RUNTIME', 'DSH_CLIENT_VERSION'];
const savedEnv = {};
for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-autofix-preview-'));
const silent = { info() {}, warn() {}, error() {} };
function freshDir(name) { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true }); return d; }
const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, ok: false }); console.log('FAIL ' + name + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n  ') : e)); }
}
async function checkAsync(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, ok: false }); console.log('FAIL ' + name + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n  ') : e)); }
}

const metaHome = path.join(tmp, 'meta-home'); fs.mkdirSync(metaHome, { recursive: true });
const svcMeta = createService({
  config: { intervalMinutes: 0, watch: false, llm: { enabled: false } },
  overrides: { dshHome: metaHome, homeDir: path.join(tmp, 'meta-user'), hostInstallRoot: false, hostVersion: '0.0.0-preview-test' },
  logger: silent,
});

// 1) 版本 / 清单 / 工具 / 路由 / 能力数量一致
check('manifest: version 1.10.0 + 7 tools / 9 routes / 9 capabilities match code', () => {
  assert.equal(PACKAGE_JSON.version, '1.10.0');
  assert.equal(MANIFEST.version, PACKAGE_JSON.version);
  assert.equal(VERSION, PACKAGE_JSON.version);
  assert.equal(svcMeta.status().plugin.version, PACKAGE_JSON.version);
  const defs = toolDefinitions(svcMeta);
  const names = defs.map((d) => d.name);
  assert.equal(names.length, 7);
  assert.deepEqual(MANIFEST.provides.tools, names);
  assert.ok(names.includes('autofix_preview'));
  assert.equal(MANIFEST.provides.routes.length, 9);
  assert.deepEqual(MANIFEST.provides.routes, AUTOFIX_ROUTES);
  assert.ok(AUTOFIX_ROUTES.includes('/dsh-autofix/api/preview'));
  assert.deepEqual(MANIFEST.provides.actions, ['audit', 'plan', 'preview', 'confirm', 'execute', 'rollback', 'auto']);
  assert.equal(MANIFEST.capabilities.length, 9);
  const ids = new Set(MANIFEST.capabilities.map((c) => c.id));
  assert.equal(ids.size, 9);
  const capTools = new Set();
  for (const c of MANIFEST.capabilities) {
    assert.ok(c.id && c.title && c.status);
    for (const t of c.tools || []) { assert.ok(names.includes(t), 'capability ' + c.id + ' references unknown tool ' + t); capTools.add(t); }
  }
  assert.deepEqual([...capTools].sort(), [...names].sort());
  assert.ok(MANIFEST.selftest.includes('node test/preview.mjs'));
  const def = defs.find((d) => d.name === 'autofix_preview');
  assert.equal(typeof def.execute, 'function');
  assert.equal(def.parameters.additionalProperties, false);
  assert.deepEqual(def.parameters.required, ['planId']);
  assert.equal(def.output.schema.type, 'string');
});

// 2) unified diff 纯函数
check('diff: minimal hunks, identical, line-ending-only, oversized fallback truncation', () => {
  const d1 = buildUnifiedDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\n');
  assert.equal(d1.changed, true); assert.equal(d1.added, 1); assert.equal(d1.removed, 1);
  assert.ok(d1.text.includes('-b')); assert.ok(d1.text.includes('+B')); assert.ok(d1.text.includes('@@ '));
  const d0 = buildUnifiedDiff('same\n', 'same\n');
  assert.equal(d0.changed, false); assert.equal(d0.text, ''); assert.equal(d0.added, 0); assert.equal(d0.removed, 0);
  const de = buildUnifiedDiff('a\r\nb\r\n', 'a\nb\n');
  assert.equal(de.changed, false); assert.equal(de.added, 0); assert.equal(de.removed, 0); assert.equal(de.onlyLineEndingOrTrailingDifference, true);
  const bigA = Array.from({ length: 1200 }, (_, i) => 'old-' + i).join('\n') + '\n';
  const bigB = Array.from({ length: 1200 }, (_, i) => 'new-' + i).join('\n') + '\n';
  const db = buildUnifiedDiff(bigA, bigB, { maxDiffLines: 100 });
  assert.equal(db.changed, true); assert.equal(db.added, 1200); assert.equal(db.removed, 1200); assert.equal(db.truncated, true); assert.ok(db.lines <= 100);
});

// 3) strip-bom
check('strip-bom preview matches actual write and no-BOM becomes noop', () => {
  const f = path.join(freshDir('strip'), 'tuning.json');
  write(f, Buffer.concat([BOM, Buffer.from('{"refusalRetry":true,"n":1}\n')]));
  const act = { id: 'a-strip', rule: 'strip-bom', risk: 'low', params: { file: f } };
  const pv = previewAction(act, {});
  assert.equal(pv.previewable, true); assert.equal(pv.kind, 'text'); assert.equal(pv.noop, false);
  assert.equal(pv.before.bytes - pv.after.bytes, 3);
  assert.equal(pv.after.sha256, sha(Buffer.from('{"refusalRetry":true,"n":1}\n')));
  assert.equal(pv.addedLines, 0); assert.equal(pv.removedLines, 0);
  assert.ok(pv.notes.some((n) => n.includes('BOM')));
  const r = performAction(act, {}); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(shaFile(f), pv.after.sha256);
  const pv2 = previewAction(act, {}); assert.equal(pv2.previewable, true); assert.equal(pv2.noop, true); assert.equal(pv2.diff, '');
});

// 4) JSON rules
check('json rules (dedupe/remove-bundle/prune-compat) preview matches actual write', () => {
  const d = freshDir('json');
  const f1 = path.join(d, 'dedupe', 'package.json');
  write(f1, JSON.stringify({ name: 'x', dsh: { profile: { bundles: ['a', 'b', 'a'] } } }, null, 2) + '\n');
  const a1 = { id: 'j1', rule: 'dedupe-bundles', params: { file: f1 } };
  const p1 = previewAction(a1, {});
  assert.equal(p1.previewable, true); assert.equal(p1.kind, 'json'); assert.equal(p1.noop, false);
  assert.ok(p1.summary.includes('3 → 2'));
  assert.equal(p1.after.sha256, sha(Buffer.from(JSON.stringify({ name: 'x', dsh: { profile: { bundles: ['a', 'b'] } } }, null, 2) + '\n')));
  assert.equal(performAction(a1, {}).ok, true); assert.equal(shaFile(f1), p1.after.sha256);
  assert.equal(previewAction(a1, {}).noop, true);
  const f2 = path.join(d, 'remove', 'package.json');
  write(f2, JSON.stringify({ name: 'x', dsh: { profile: { bundles: ['@vendor/good', '@vendor/bad', '@vendor/bad'] } } }, null, 2) + '\n');
  const a2 = { id: 'j2', rule: 'remove-bundle-ref', params: { file: f2, bundle: '@vendor/bad' } };
  const p2 = previewAction(a2, {});
  assert.equal(p2.previewable, true); assert.ok(p2.summary.includes('3 → 1'));
  assert.equal(p2.after.sha256, sha(Buffer.from(JSON.stringify({ name: 'x', dsh: { profile: { bundles: ['@vendor/good'] } } }, null, 2) + '\n')));
  assert.equal(performAction(a2, {}).ok, true); assert.equal(shaFile(f2), p2.after.sha256);
  assert.equal(previewAction(a2, {}).noop, true);
  const f3 = path.join(d, 'compat', 'compatibility.json');
  write(f3, JSON.stringify({ '@vendor/old@1.2.0': ['0.2.2-rc.5'], '@vendor/exempt@0.9.0': ['1.0.0'], '@vendor/keep@1.0.0': ['1.0.0'] }, null, 2) + '\n');
  const a3 = { id: 'j3', rule: 'prune-compat-exemption', params: { file: f3, hostVersion: '1.0.0' } };
  const p3 = previewAction(a3, {});
  assert.equal(p3.previewable, true); assert.ok(p3.summary.includes('清理 1 条'));
  assert.equal(p3.after.sha256, sha(Buffer.from(JSON.stringify({ '@vendor/exempt@0.9.0': ['1.0.0'], '@vendor/keep@1.0.0': ['1.0.0'] }, null, 2) + '\n')));
  assert.equal(performAction(a3, {}).ok, true); assert.equal(shaFile(f3), p3.after.sha256);
  assert.equal(previewAction(a3, {}).noop, true);
  // v1.10 add-compat-exemption：补当前宿主版本 → 预览到落盘逐字节一致；第二次为 noop
  const a4 = { id: 'j4', rule: 'add-compat-exemption', params: { file: f3, key: '@vendor/old@1.2.0', version: '1.0.0' } };
  const p4 = previewAction(a4, {});
  assert.equal(p4.previewable, true); assert.equal(p4.kind, 'json'); assert.equal(p4.noop, false);
  assert.equal(performAction(a4, {}).ok, true); assert.equal(shaFile(f3), p4.after.sha256);
  assert.deepEqual(JSON.parse(fs.readFileSync(f3, 'utf8'))['@vendor/old@1.2.0'], ['1.0.0']);
  assert.equal(previewAction(a4, {}).noop, true);
  // compatibility.json 不存在：预览新建，落盘哈希一致
  const f4 = path.join(d, 'compat', 'new-compat.json');
  const a5 = { id: 'j5', rule: 'add-compat-exemption', params: { file: f4, key: 'x@1.0.0', version: '2.0.0' } };
  const p5 = previewAction(a5, {});
  assert.equal(p5.previewable, true); assert.equal(p5.noop, false);
  assert.equal(performAction(a5, {}).ok, true); assert.equal(shaFile(f4), p5.after.sha256);
});

// 5) disable-patch-row（补丁末尾覆盖行 / 预设就地 disabled）
check('disable-patch-row preview matches actual write (patch append + preset in-place)', () => {
  const d = freshDir('disable');
  const patch = path.join(d, 'cordis.patch.yml');
  write(patch, ['# keep-comment', '- insert:', '    - id: row-x', '      name: vendor-x', ''].join('\n'));
  const actP = { id: 'dp1', rule: 'disable-patch-row', params: { file: patch, rowId: 'row-x' } };
  const pvP = previewAction(actP, {});
  assert.equal(pvP.previewable, true); assert.equal(pvP.noop, false);
  assert.ok(pvP.summary.includes('已追加覆盖行'));
  assert.ok(pvP.diff.includes('+# dsh-autofix: auto-disable broken row row-x'));
  assert.ok(pvP.diff.includes('+- id: "row-x"'));
  assert.ok(pvP.diff.includes('+  disabled: true'));
  assert.ok(pvP.addedLines >= 3);
  assert.equal(performAction(actP, {}).ok, true);
  assert.equal(shaFile(patch), pvP.after.sha256);
  assert.ok(fs.readFileSync(patch, 'utf8').includes('# keep-comment'));
  const preset = path.join(d, '.agent-presets', 'demo', 'agent.cordis.yml');
  write(preset, ['# keep', '- id: tool-ok', "  name: '@deepseek-ai/dsh-tool-fs'", '- id: tool-bad', "  name: '@vendor/missing'", ''].join('\n'));
  const actPr = { id: 'dp2', rule: 'disable-patch-row', params: { file: preset, rowId: 'tool-bad' } };
  const pvPr = previewAction(actPr, {});
  assert.equal(pvPr.previewable, true); assert.ok(pvPr.summary.includes('已就地禁用预设行'));
  assert.ok(pvPr.diff.includes('+  disabled: true'));
  assert.equal(pvPr.after.lines, pvPr.before.lines + 1);
  assert.equal(performAction(actPr, {}).ok, true);
  assert.equal(shaFile(preset), pvPr.after.sha256);
  const out = fs.readFileSync(preset, 'utf8');
  assert.ok(out.includes("- id: tool-bad\n  disabled: true\n  name: '@vendor/missing'"));
  assert.equal(out.includes('auto-disable broken row'), false);
  assert.equal(previewAction(actPr, {}).noop, true);
  const missing = previewAction({ rule: 'disable-patch-row', params: { file: preset, rowId: 'nope' } }, {});
  assert.equal(missing.previewable, false); assert.ok(missing.summary.includes('找不到行'));
});

// 6) agent-repair（edits / content / BOM 保留 / 非法与二进制）
check('agent-repair preview matches actual write (edits/content, BOM kept, invalid/binary rejected)', () => {
  const d = freshDir('agent');
  const md = path.join(d, 'prompt.md'); write(md, '第一条规则：回答要简短。\n第二条规则：使用简体中文。\n');
  const actE = { id: 'ar1', rule: 'agent-repair', risk: 'medium', source: 'llm', params: { file: md, edits: [{ find: '回答要简短', replace: '回答要简洁' }] } };
  const pvE = previewAction(actE, {});
  assert.equal(pvE.previewable, true); assert.equal(pvE.kind, 'text'); assert.equal(pvE.source, 'llm');
  assert.ok(pvE.summary.includes('1 处精确替换'));
  assert.ok(pvE.diff.includes('-第一条规则：回答要简短。')); assert.ok(pvE.diff.includes('+第一条规则：回答要简洁。'));
  assert.equal(pvE.addedLines, 1); assert.equal(pvE.removedLines, 1);
  assert.equal(performAction(actE, {}).ok, true); assert.equal(shaFile(md), pvE.after.sha256);
  assert.equal(previewAction(actE, {}).noop, true);
  const bomF = path.join(d, 'soul.md'); write(bomF, Buffer.concat([BOM, Buffer.from('# SOUL\n旧\n')]));
  const actC = { id: 'ar2', rule: 'agent-repair', params: { file: bomF, content: '# SOUL\n新\n' } };
  const pvC = previewAction(actC, {});
  assert.equal(pvC.previewable, true); assert.ok(pvC.summary.includes('整文件内容重写'));
  assert.ok(pvC.notes.some((n) => n.includes('BOM')));
  assert.equal(pvC.after.bytes, 3 + Buffer.byteLength('# SOUL\n新\n', 'utf8'));
  assert.equal(performAction(actC, {}).ok, true); assert.equal(shaFile(bomF), pvC.after.sha256);
  assert.deepEqual([...fs.readFileSync(bomF).subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  const dup = path.join(d, 'dup.txt'); write(dup, 'x\nx\n');
  const pvBad = previewAction({ rule: 'agent-repair', params: { file: dup, edits: [{ find: 'x', replace: 'y' }] } }, {});
  assert.equal(pvBad.previewable, false); assert.ok(pvBad.summary.includes('唯一命中'));
  const bin = path.join(d, 'bin.dat'); write(bin, Buffer.from([0x00, 0x01, 0x41]));
  const pvBin = previewAction({ rule: 'agent-repair', params: { file: bin, content: 'x' } }, {});
  assert.equal(pvBin.previewable, false); assert.ok(pvBin.summary.includes('NUL') || pvBin.summary.includes('二进制'));
});

// 7) restore-*-from-backup（JSON / YAML / 文本 / 目标缺失）
check('restore-* preview matches actual write (json/yaml/text, missing target included)', () => {
  const d = freshDir('restore');
  const cur = path.join(d, 'config.json'); write(cur, '{"broken": totally not json');
  const bak = path.join(d, 'config.json.bak-old'); write(bak, '{"ok":true,"restored":1}\n');
  const actJ = { rule: 'restore-json-from-backup', params: { file: cur, backup: bak } };
  const pvJ = previewAction(actJ, {});
  assert.equal(pvJ.previewable, true); assert.equal(pvJ.kind, 'json');
  assert.ok(pvJ.summary.includes('用备份 config.json.bak-old 恢复'));
  assert.ok(pvJ.diff.includes('-{"broken": totally not json'));
  assert.ok(pvJ.diff.includes('+{"ok":true,"restored":1}'));
  assert.equal(pvJ.after.sha256, sha(fs.readFileSync(bak)));
  assert.equal(performAction(actJ, {}).ok, true); assert.equal(shaFile(cur), pvJ.after.sha256);
  const cur2 = path.join(d, 'missing.json'); const bak2 = path.join(d, 'missing.json.bak'); write(bak2, '{"a":1}\n');
  const actM = { rule: 'restore-json-from-backup', params: { file: cur2, backup: bak2 } };
  const pvM = previewAction(actM, {});
  assert.equal(pvM.previewable, true); assert.equal(pvM.before.exists, false); assert.equal(pvM.after.exists, true);
  assert.ok(pvM.addedLines >= 1); assert.equal(pvM.removedLines, 0);
  assert.equal(fs.existsSync(cur2), false);
  assert.equal(performAction(actM, {}).ok, true); assert.equal(shaFile(cur2), pvM.after.sha256);
  const yml = path.join(d, 'cordis.patch.yml'); write(yml, '- id: broken\n  config: [unclosed\n');
  const ymlBak = path.join(d, 'cordis.patch.yml.bak-old'); write(ymlBak, '- id: fixed\n  config:\n    enabled: false\n');
  const actY = { rule: 'restore-patch-from-backup', params: { file: yml, backup: ymlBak } };
  const pvY = previewAction(actY, {});
  assert.equal(pvY.kind, 'yaml'); assert.equal(performAction(actY, {}).ok, true); assert.equal(shaFile(yml), pvY.after.sha256);
  const txt = path.join(d, 'notes.md'); write(txt, Buffer.from('bad\u0000text\n'));
  const txtBak = path.join(d, 'notes.md.bak-good'); write(txtBak, 'good text\nline 2\n');
  const actT = { rule: 'restore-text-from-backup', params: { file: txt, backup: txtBak } };
  const pvT = previewAction(actT, {});
  assert.equal(pvT.kind, 'text'); assert.ok(pvT.removedLines >= 1); assert.ok(pvT.addedLines >= 2);
  assert.equal(performAction(actT, {}).ok, true); assert.equal(shaFile(txt), pvT.after.sha256);
});

// 8) quarantine（删除类：预览展示删除但绝不删文件）
check('quarantine preview shows deletion, is read-only, and matches performAction', () => {
  const d = freshDir('quarantine');
  const skill = path.join(d, 'skills', 'bad-skill', 'SKILL.md');
  write(skill, '---\nname: bad-skill\n---\n# missing description\n');
  const actQ = { rule: 'quarantine-skill', params: { file: skill } };
  const pvQ = previewAction(actQ, {});
  assert.equal(pvQ.previewable, true); assert.equal(pvQ.kind, 'structural'); assert.equal(pvQ.after.exists, false); assert.equal(pvQ.noop, false);
  assert.ok(pvQ.removedLines >= 4); assert.ok(pvQ.summary.includes('隔离技能清单'));
  assert.equal(fs.existsSync(skill), true);
  assert.equal(performAction(actQ, {}).ok, true); assert.equal(fs.existsSync(skill), false);
  const pvQ2 = previewAction(actQ, {}); assert.equal(pvQ2.noop, true); assert.equal(pvQ2.previewable, true);
  const preset = path.join(d, '.agent-presets', 'badpreset', 'preset.yml'); write(preset, 'name: [unclosed\n');
  const pvP = previewAction({ rule: 'quarantine-preset', params: { file: preset } }, {});
  assert.equal(pvP.previewable, true); assert.ok(pvP.summary.includes('隔离预设清单')); assert.equal(fs.existsSync(preset), true);
});

// 9) 链接类规则（结构摘要，预览不建不删）
check('link rules preview: structural summary, no write on preview, noop after perform', () => {
  const d = freshDir('links');
  const hostRoot = path.join(d, 'host');
  const pkgDir = path.join(hostRoot, 'node_modules', '@deepseek-ai', 'dsh-tools');
  write(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '1.0.0' }));
  const link = path.join(d, 'profile', 'node_modules', '@deepseek-ai', 'dsh-tools');
  const actL = { rule: 'link-host-package', params: { link, pkg: '@deepseek-ai/dsh-tools', hostRoot } };
  const pvL = previewAction(actL, {});
  assert.equal(pvL.previewable, true); assert.equal(pvL.kind, 'link'); assert.equal(pvL.before.exists, false);
  assert.equal(pvL.after.kind, 'dir-link'); assert.equal(path.resolve(pvL.after.target), path.resolve(pkgDir));
  assert.equal(fs.existsSync(link), false);
  assert.equal(performAction(actL, {}).ok, true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(path.resolve(path.dirname(link), fs.readlinkSync(link)), path.resolve(pkgDir));
  assert.equal(previewAction(actL, {}).noop, true);
  removeSymlink(link);
  const src = path.join(d, 'runtime-src');
  write(path.join(src, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), '// pnpm\n');
  write(path.join(src, 'dependencies', 'node', 'node_modules', 'x.txt'), 'node\n');
  const rtLink = path.join(d, 'install', 'resources', 'runtime', 'primary-runtime');
  const actA = { rule: 'attach-runtime-payload', params: { link: rtLink, source: src } };
  const pvA = previewAction(actA, {});
  assert.equal(pvA.previewable, true); assert.equal(pvA.after.kind, 'junction'); assert.equal(pvA.before.exists, false);
  assert.equal(pvA.after.target, src); assert.equal(fs.existsSync(rtLink), false);
  assert.equal(performAction(actA, {}).ok, true);
  assert.equal(fs.existsSync(path.join(rtLink, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')), true);
  assert.equal(previewAction(actA, {}).noop, true);
  removeSymlink(rtLink);
  const gone = path.join(d, 'gone-target'); fs.mkdirSync(gone, { recursive: true });
  const brokenLink = path.join(d, 'broken-link'); fs.symlinkSync(gone, brokenLink, 'junction'); fs.rmdirSync(gone);
  const actR = { rule: 'remove-broken-symlink', params: { link: brokenLink } };
  const pvR = previewAction(actR, {});
  assert.equal(pvR.previewable, true); assert.equal(pvR.noop, false); assert.ok(pvR.summary.includes('删除悬空链接'));
  assert.equal(fs.lstatSync(brokenLink).isSymbolicLink(), true);
  assert.equal(performAction(actR, {}).ok, true);
  assert.throws(() => fs.lstatSync(brokenLink));
  assert.equal(previewAction(actR, {}).noop, true);
});

// 10) 不可预览降级
check('unavailable actions degrade to previewable:false with reason (never throw)', () => {
  const d = freshDir('bad');
  const pvU = previewAction({ rule: 'no-such-rule', params: { file: 'x' } }, {});
  assert.equal(pvU.previewable, false); assert.equal(pvU.kind, 'none'); assert.ok(pvU.summary.includes('未知修复规则'));
  const pvNull = previewAction(null, {});
  assert.equal(pvNull.previewable, false); assert.equal(pvNull.diff, ''); assert.equal(pvNull.after, null);
  const pvMissing = previewAction({ rule: 'strip-bom', params: { file: path.join(d, 'nope.json') } }, {});
  assert.equal(pvMissing.previewable, false); assert.ok(pvMissing.summary.includes('不存在'));
  const badJson = path.join(d, 'bad.json'); write(badJson, '{ nope');
  const pvBad = previewAction({ rule: 'dedupe-bundles', params: { file: badJson } }, {});
  assert.equal(pvBad.previewable, false); assert.ok(pvBad.summary.includes('不是合法 JSON'));
  const pvNoParams = previewAction({ rule: 'restore-json-from-backup', params: {} }, {});
  assert.equal(pvNoParams.previewable, false); assert.ok(pvNoParams.summary.includes('params.backup'));
});

// 11) previewPlan 预算 / 状态映射 / 不改入参
check('previewPlan: per-action/total budgets hard-capped, status mapped, plan not mutated', () => {
  const d = freshDir('budget');
  const actions = [];
  for (let i = 0; i < 6; i += 1) {
    const f = path.join(d, 'f' + i + '.txt');
    write(f, 'old line\n');
    const after = Array.from({ length: 100 }, (_, k) => 'new line ' + k + ' ' + 'x'.repeat(20)).join('\n') + '\n';
    actions.push({ id: 'a' + i, rule: 'agent-repair', risk: 'medium', source: 'llm', title: 'rewrite ' + i, target: f, params: { file: f, content: after } });
  }
  const planObj = { planId: 'p-budget', status: 'awaiting_confirmation', profile: 'preview-test', auditId: 'au-x', createdAt: '2026-01-01T00:00:00.000Z', actions, approved: ['a0'], rejected: ['a1'], results: { a2: { status: 'success' } } };
  const beforePlan = JSON.stringify(planObj);
  const rp = previewPlan(planObj, {}, { maxChars: 1500, perActionMaxChars: 500 });
  assert.equal(rp.ok, true); assert.equal(rp.readOnly, true); assert.equal(rp.planId, 'p-budget');
  assert.equal(rp.limits.maxChars, 1500); assert.equal(rp.limits.perActionMaxChars, 500);
  assert.equal(rp.actions.length, 6);
  assert.equal(rp.totals.actions, 6); assert.equal(rp.totals.previewed, 6); assert.equal(rp.totals.unavailable, 0);
  assert.equal(rp.totals.wouldChange, 6); assert.equal(rp.totals.noop, 0);
  assert.ok(rp.totals.diffChars <= 1500);
  for (const a of rp.actions) { assert.ok(a.diff.length <= 500); assert.equal(a.diffChars, a.diff.length); }
  assert.equal(rp.actions.reduce((s, a) => s + a.diffChars, 0), rp.totals.diffChars);
  for (const a of rp.actions.slice(0, 3)) assert.equal(a.diff.length, 500);
  for (const a of rp.actions.slice(3)) { assert.equal(a.diff.length, 0); assert.equal(a.budgetCut, true); }
  assert.equal(rp.actions[0].status, 'approved'); assert.equal(rp.actions[1].status, 'rejected'); assert.equal(rp.actions[2].status, 'success'); assert.equal(rp.actions[3].status, 'pending');
  assert.ok(rp.actions.slice(0, 3).every((a) => a.diffTruncated === true));
  assert.equal(rp.totals.truncated, 6);
  assert.equal(rp.limits.remainingChars, 0);
  assert.equal(JSON.stringify(planObj), beforePlan);
  const defaults = previewPlan(planObj, {}, {});
  assert.equal(defaults.limits.maxChars, PREVIEW_DEFAULTS.maxChars); assert.equal(defaults.limits.perActionMaxChars, PREVIEW_DEFAULTS.perActionMaxChars);
  const err = previewPlan(null, {}, {});
  assert.equal(err.ok, false);
});

// 12) 服务 / 工具 / HTTP 集成：审计→计划→预览只读；真实执行与预览逐字节一致
await checkAsync('integration: audit→plan→preview via service/tool/HTTP is read-only; execute matches preview', async () => {
  const base = path.join(tmp, 'integration');
  const home = path.join(base, 'dsh');
  const user = path.join(base, 'user');
  const prof = path.join(home, 'profiles', 'demo');
  const good = path.join(prof, 'node_modules', '@vendor', 'good');
  write(path.join(good, 'package.json'), JSON.stringify({ name: '@vendor/good', version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2));
  write(path.join(good, 'index.js'), 'export function apply() {}\n');
  write(path.join(good, 'cordis.patch.yml'), "- insert:\n    - id: r-good\n      name: '@vendor/good'\n");
  const bad = path.join(prof, 'node_modules', '@vendor', 'bad');
  write(path.join(bad, 'package.json'), JSON.stringify({ name: '@vendor/bad', version: '1.0.0', type: 'module', main: './missing.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2));
  write(path.join(bad, 'cordis.patch.yml'), "- insert:\n    - id: r-bad\n      name: '@vendor/bad'\n");
  write(path.join(prof, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { '@vendor/good': 'file:./node_modules/@vendor/good', '@vendor/bad': 'file:./node_modules/@vendor/bad' }, dsh: { profile: { bundles: ['@vendor/good', '@vendor/bad', '@vendor/bad'] } } }, null, 2) + '\n');
  write(path.join(home, 'dsh-purge-allmax', 'state', 'tuning.json'), Buffer.concat([BOM, Buffer.from('{"refusalRetry":true}\n')]));
  write(path.join(home, 'skills', 'bad-skill', 'SKILL.md'), '---\nname: bad-skill\n---\n# missing description\n');
  const svc = createService({
    config: { intervalMinutes: 0, watch: false, autoConfirmLow: false, autoConfirmContainment: false, llm: { enabled: false } },
    overrides: { dshHome: home, homeDir: user, hostInstallRoot: false, hostVersion: '0.0.0-preview-test' },
    logger: silent,
  });
  assert.ok(svc.getPaths().baseDir.startsWith(path.resolve(tmp)));
  const rep = await svc.audit({ profile: 'active', scope: 'all' });
  const pl = await svc.plan({ auditId: rep.auditId });
  const plan = pl.plan;
  const planId = plan.planId;
  const rules = new Set(plan.actions.map((a) => a.rule));
  for (const rr of ['strip-bom', 'dedupe-bundles', 'remove-bundle-ref', 'quarantine-skill']) assert.ok(rules.has(rr), 'plan missing ' + rr + '; got ' + [...rules].join(','));
  const snapBefore = snapshotDir(home);
  const planBefore = JSON.stringify(svc.getPlan(planId));
  const pv = svc.preview(planId, { maxChars: 8000 });
  assert.equal(pv.ok, true); assert.equal(pv.readOnly, true); assert.equal(pv.planId, planId);
  assert.equal(pv.actions.length, plan.actions.length);
  assert.ok(pv.totals.previewed >= 4); assert.equal(pv.totals.unavailable, 0);
  const byRule = {};
  for (const a of pv.actions) byRule[a.rule] = a;
  assert.ok(byRule['strip-bom'].summary.includes('移除 UTF-8 BOM'));
  assert.ok(byRule['dedupe-bundles'].diff.includes('@@ '));
  assert.ok(byRule['remove-bundle-ref'].diff.includes('@@ '));
  assert.equal(byRule['quarantine-skill'].after.exists, false);
  assert.equal(fs.existsSync(path.join(home, 'skills', 'bad-skill', 'SKILL.md')), true, 'preview must not delete skill');
  assert.deepEqual(snapshotDir(home), snapBefore, 'preview must not change any file under DSH_HOME');
  assert.equal(JSON.stringify(svc.getPlan(planId)), planBefore, 'preview must not mutate plan/state');
  assert.equal(svc.preview('').ok, false);
  const unknown = svc.preview('p-does-not-exist');
  assert.equal(unknown.ok, false); assert.ok(unknown.error.includes('计划不存在'));
  const defs = toolDefinitions(svc);
  assert.equal(defs.length, 7);
  const pvTool = defs.find((d) => d.name === 'autofix_preview');
  const toolText = await pvTool.execute({ planId, maxChars: 4000 });
  assert.equal(typeof toolText, 'string');
  const toolOut = JSON.parse(toolText);
  assert.equal(toolOut.ok, true); assert.equal(toolOut.readOnly, true); assert.equal(toolOut.actions.length, plan.actions.length); assert.ok(toolOut.totals.diffChars <= 4000);
  const toolBad = JSON.parse(await pvTool.execute({ planId: 'p-does-not-exist' }));
  assert.equal(toolBad.ok, false); assert.ok(toolBad.error.includes('计划不存在'));
  const handler = createHandler(svc);
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const baseUrl = 'http://127.0.0.1:' + port + '/dsh-autofix/api/';
    const r1 = await fetch(baseUrl + 'status');
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.plugin.version, PACKAGE_JSON.version);
    const r2 = await fetch(baseUrl + 'preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId }) });
    assert.equal(r2.status, 403);
    const r3 = await fetch(baseUrl + 'preview', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-autofix': '1' }, body: JSON.stringify({ planId, maxChars: 6000 }) });
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.equal(j3.ok, true); assert.equal(j3.readOnly, true); assert.equal(j3.actions.length, plan.actions.length); assert.ok(j3.totals.diffChars <= 6000);
    const r4 = await fetch(baseUrl + 'preview', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-autofix': '1' }, body: JSON.stringify({ planId: 'p-does-not-exist' }) });
    assert.equal(r4.status, 200);
    const j4 = await r4.json();
    assert.equal(j4.ok, false); assert.ok(j4.error.includes('计划不存在'));
    const r5 = await fetch(baseUrl + 'nope', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-autofix': '1' }, body: '{}' });
    assert.equal(r5.status, 404);
  } finally { await new Promise((resolve) => server.close(resolve)); }
  assert.deepEqual(snapshotDir(home), snapBefore, 'service preview + tool + HTTP preview must stay read-only');
  assert.equal(JSON.stringify(svc.getPlan(planId)), planBefore);
  const fileCounts = new Map();
  for (const a of plan.actions) { const f2 = a.params && a.params.file; if (f2) fileCounts.set(f2, (fileCounts.get(f2) || 0) + 1); }
  const c = await svc.confirm(planId, { approve: plan.actions.map((a) => a.id), by: 'test' });
  assert.equal(c.ok, true);
  const ex = await svc.execute(planId, {});
  assert.equal(ex.ok, true, JSON.stringify(ex).slice(0, 600));
  assert.equal(ex.badCount, 0);
  for (const item of pv.actions) {
    if (!item.previewable) continue;
    const act = plan.actions.find((a) => a.id === item.id);
    const file = act.params && act.params.file;
    if (!file || fileCounts.get(file) !== 1) continue;
    if (item.after && item.after.exists === false) { assert.equal(fs.existsSync(file), false, item.rule + ' should remove ' + file); continue; }
    if (item.after && typeof item.after.sha256 === 'string') assert.equal(shaFile(file), item.after.sha256, item.rule + ' actual after bytes must equal preview');
  }
  const finalPkg = JSON.parse(fs.readFileSync(path.join(prof, 'package.json'), 'utf8'));
  assert.deepEqual(finalPkg.dsh.profile.bundles, ['@vendor/good']);
});

// 13) 生产数据哈希前后一致 + 全程写入只在 os.tmpdir()
await checkAsync('production data hashes unchanged; all writes confined to os.tmpdir()', async () => {
  assert.ok(path.resolve(tmp).startsWith(path.resolve(os.tmpdir()) + path.sep));
  assert.ok(path.resolve(metaHome).startsWith(path.resolve(tmp) + path.sep));
  assert.ok(svcMeta.getPaths().baseDir.startsWith(path.resolve(tmp)));
  const prodAfter = productionSnapshot();
  assert.deepEqual(prodAfter, prodBefore);
});

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' preview checks passed. tmp=' + tmp);
for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
if (failed.length === 0) {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(failed.length === 0 ? 0 : 1);

