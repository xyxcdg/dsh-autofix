/**
 * 宿主安装树扫描（host plane）。
 *
 * 背景：插件管理、CLI、office skills 都依赖安装目录里的 runtime payload
 * （<install>/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs）。
 * DSH 升级偶尔只搬了一部分 payload，路径缺失会让「装/更/卸插件」在第一步就抛
 * MODULE_NOT_FOUND，而 GUI 只显示「失败」，没有任何指向安装树的线索。
 * 这一层把安装树、runtime manifest、plugin-manager 操作日志、profile 依赖一起纳入审查。
 *
 * 设计原则：
 *  - 只读：唯一的写动作是 executors 的 attach-runtime-payload（建目录联接，可回滚）。
 *  - 数据驱动：内置探针 + env.hostProbes 自定义探针（path-exists / json-field / exec），
 *    新增一类检查不需要改本文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { errMessage, readBuffer, safeReaddir, stripBom } from './util.js';

const PROFILE = 'host-install';
const PNPM_REL = ['dependencies', 'pnpm', 'bin', 'pnpm.mjs'];
const PNPM_DIST_REL = ['dependencies', 'pnpm', 'dist', 'pnpm.mjs'];
const NODE_REL = ['dependencies', 'node'];

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function linkTargetOf(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isSymbolicLink()) return null;
    return path.resolve(path.dirname(p), fs.readlinkSync(p));
  } catch { return null; }
}

function realpathSafe(p) {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

function readJson(file) {
  const r = readBuffer(file);
  if (!r.ok) return { ok: false, error: r.error };
  try { return { ok: true, value: JSON.parse(stripBom(r.buf.toString('utf8'))), size: r.size, mtimeMs: r.mtimeMs }; }
  catch (e) { return { ok: false, error: errMessage(e), size: r.size }; }
}

/**
 * 从 DSH 安装锚点（.../resources/app/dsh 或 .../resources/app.asar/dsh）上溯到安装根。
 * env.hostInstallRoot 可以显式覆盖（字符串）或显式关闭（false）。
 * 找不到 resources 祖先时返回 null（宿主平面整体跳过，不误报）。
 */
export function resolveInstallRoot(env) {
  const e = env && typeof env === 'object' ? env : {};
  if (e.hostInstallRoot === false) return null;
  if (typeof e.hostInstallRoot === 'string' && e.hostInstallRoot) {
    try { return path.resolve(e.hostInstallRoot); } catch { return null; }
  }
  const dshRoot = e.dshRoot;
  if (typeof dshRoot !== 'string' || !dshRoot) return null;
  let cur = path.resolve(dshRoot);
  for (let i = 0; i < 8; i += 1) {
    if (path.basename(cur).toLowerCase() === 'resources') return path.dirname(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/** 安装树里与本插件相关的关键路径集合。 */
export function runtimeLayout(installRoot) {
  if (!installRoot) return null;
  const resources = path.join(installRoot, 'resources');
  const runtimeDir = path.join(resources, 'runtime');
  const primaryRuntime = path.join(runtimeDir, 'primary-runtime');
  return {
    installRoot,
    resources,
    runtimeDir,
    primaryRuntime,
    pnpmMjs: path.join(primaryRuntime, ...PNPM_REL),
    pnpmDist: path.join(primaryRuntime, ...PNPM_DIST_REL),
    nodeDir: path.join(primaryRuntime, ...NODE_REL),
    manifest: path.join(primaryRuntime, 'runtime.json'),
    binDir: path.join(runtimeDir, 'bin'),
    appDsh: path.join(resources, 'app', 'dsh'),
    appAsar: path.join(resources, 'app.asar'),
    appUnpacked: path.join(resources, 'app.asar.unpacked'),
  };
}

function probePayload(dir) {
  const pnpmMjs = path.join(dir, ...PNPM_REL);
  const pnpmDist = path.join(dir, ...PNPM_DIST_REL);
  const nodeDir = path.join(dir, ...NODE_REL);
  const manifest = readJson(path.join(dir, 'runtime.json'));
  const hasPnpm = isFile(pnpmMjs) || isFile(pnpmDist);
  const hasNode = isDir(nodeDir);
  return {
    dir,
    pnpmMjs: isFile(pnpmMjs) ? pnpmMjs : (isFile(pnpmDist) ? pnpmDist : null),
    nodeDir: hasNode ? nodeDir : null,
    manifest: manifest.ok ? manifest.value : null,
    complete: hasPnpm && hasNode,
  };
}

/** 可能存有完整 runtime payload 的候选目录（按可信度排序）。 */
function collectPayloadCandidates(env, layout) {
  const out = [];
  const seen = new Set();
  const push = (dir, source) => {
    if (typeof dir !== 'string' || !dir) return;
    let abs;
    try { abs = path.resolve(dir); } catch { return; }
    const key = abs.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (!isDir(abs)) return;
    out.push({ dir: abs, source, probe: probePayload(abs) });
  };
  push(process.env.DSH_PRIMARY_RUNTIME, 'env:DSH_PRIMARY_RUNTIME');
  const rtRoot = path.join(env.dshHome, 'dsh-runtimes');
  for (const ent of safeReaddir(rtRoot)) {
    if (ent.isDirectory()) push(path.join(rtRoot, ent.name), `dsh-home:dsh-runtimes/${ent.name}`);
  }
  push(path.join(env.dshHome, 'dsh-runtimes'), 'dsh-home:dsh-runtimes');
  if (layout) {
    push(path.join(layout.resources, 'primary-runtime'), 'install:resources/primary-runtime');
    push(path.join(layout.resources, 'runtime', 'primary-runtime.bak'), 'install:runtime/primary-runtime.bak');
    push(path.join(layout.installRoot, 'runtime', 'primary-runtime'), 'install:runtime/primary-runtime');
  }
  return out;
}

const FAIL_RX = /Error:|Cannot find module|ERR_PNPM|ELIFECYCLE|EACCES|EPERM|ENOTFOUND|ETIMEDOUT|ENOSPC|EBUSY|command failed/i;

function failureSignature(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  if (!FAIL_RX.test(raw)) return null;
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const errLine = lines.find((l) => /^Error:|Cannot find module|ERR_PNPM|ELIFECYCLE|EACCES|EPERM|ENOTFOUND|ETIMEDOUT|ENOSPC|EBUSY|command failed/i.test(l)) || lines[0] || '';
  const codeLine = lines.find((l) => /^code:\s*'?[A-Z_]+/.test(l)) || '';
  return {
    signature: `${errLine}${codeLine ? ` | ${codeLine}` : ''}`.replace(/\s+/g, ' ').slice(0, 300),
    errLine: errLine.slice(0, 300),
    code: codeLine.replace(/^code:\s*'?/, '').replace(/'?$/, '').slice(0, 60),
  };
}

/**
 * 探针/对照/临时 profile 不算现役（与 scanner 的 active 口径一致）。
 * adapt-* 之类会把 desktop 的 node_modules 整棵拷去试装，天然带「外来虚拟存储」，
 * 报出来是噪声；它们的操作日志也会刷出成千上万条，拖慢扫描。
 */
const PROBE_PROFILE_RX = /^(adapt-|tmp|temp|test|probe|fixture)/i;
const PROBE_NAME_RX = /(dumpcheck|probe|fixture|snapshot)/i;
function isProbeProfileName(name) {
  return PROBE_PROFILE_RX.test(name) || PROBE_NAME_RX.test(name);
}
/** 单个 profile 最多取多少个最新操作目录，防止探针 profile 把扫描拖成几万次 stat。 */
const MAX_OPS_PER_PROFILE = 60;

/**
 * pnpm 的虚拟存储位置与当前 profile 不符。
 * 换盘/换机时把 node_modules 整棵拷过来最典型的后果：pnpm 报
 * ERR_PNPM_UNEXPECTED_VIRTUAL_STORE，插件装/更/卸在第一步就被拒。
 * 依据是 pnpm 自己写的 node_modules/.modules.yaml 里的 virtualStoreDir，不是猜。
 */
function readDeclaredVirtualStore(profileDir) {
  const yml = path.join(profileDir, 'node_modules', '.modules.yaml');
  const r = readBuffer(yml);
  if (!r.ok) return null;
  const text = r.buf.subarray(0, 16384).toString('utf8');
  // pnpm v11+ 把 .modules.yaml 写成 JSON 风格：键带引号、值带引号、行尾逗号；旧版是裸 YAML 标量
  const m = /^[ \t]*["']?virtualStoreDir["']?[ \t]*:[ \t]*(.+)$/m.exec(text);
  if (!m) return null;
  let value = stripBom(m[1]).trim();
  if (value.endsWith(',')) value = value.slice(0, -1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    // 双引号串里反斜杠是转义：Windows 路径写成 C:\\Users\\...
    value = value.slice(1, -1).replace(/\\\\/g, '\\');
  } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    value = value.slice(1, -1);
  }
  return value || null;
}

function foreignVirtualStore(profileDir) {
  const declared = readDeclaredVirtualStore(profileDir);
  // 解析不出绝对路径就不下结论：宁可漏报，也不能因为脏字符串把健康 profile 误判成换盘
  if (!declared || !path.isAbsolute(declared)) return null;
  const expected = path.join(profileDir, 'node_modules', '.pnpm');
  let same = false;
  try {
    same = path.resolve(declared).toLowerCase() === path.resolve(expected).toLowerCase();
  } catch {
    return null;
  }
  if (same) return null;
  return { declared, expected, file: path.join(profileDir, 'node_modules', '.modules.yaml') };
}

/** 扫各 profile 的 .plugin-manager/logs/operation-*，按时间倒序找出「连续失败」条纹。 */
function scanPluginManagerLogs(profilesDir, limit = 12) {
  const entries = [];
  for (const pEnt of safeReaddir(profilesDir)) {
    if (!pEnt.isDirectory() || isProbeProfileName(pEnt.name)) continue;
    const logsDir = path.join(profilesDir, pEnt.name, '.plugin-manager', 'logs');
    const ops = safeReaddir(logsDir).filter((o) => o.isDirectory() && /^operation-/i.test(o.name));
    if (ops.length === 0) continue;
    // 目录名是随机串，不含时间；用目录 mtime 排序后只保留最新的 N 个
    const stamped = [];
    for (const opEnt of ops) {
      const opDir = path.join(logsDir, opEnt.name);
      let st = null;
      try { st = fs.statSync(opDir); } catch { continue; }
      stamped.push({ opDir, opEnt, mtimeMs: st.mtimeMs });
    }
    stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const it of stamped.slice(0, MAX_OPS_PER_PROFILE)) {
      const logFile = path.join(it.opDir, 'pnpm.log');
      if (!isFile(logFile)) continue;
      entries.push({ profile: pEnt.name, op: it.opEnt.name, dir: it.opDir, logFile, mtimeMs: it.mtimeMs });
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const tail = entries.slice(0, Math.max(1, Math.min(80, limit)));
  const results = tail.map((e) => {
    const r = readBuffer(e.logFile);
    const text = r.ok ? r.buf.subarray(0, 64 * 1024).toString('utf8') : '';
    return { ...e, failure: failureSignature(text), textHead: text.slice(0, 600) };
  });
  let streak = 0;
  for (const it of results) {
    if (!it.failure) break;
    streak += 1;
  }
  const lastOk = entries.find((e) => {
    const r = readBuffer(e.logFile);
    return r.ok && !failureSignature(r.buf.subarray(0, 64 * 1024).toString('utf8'));
  }) || null;
  return { entries: results, streak, lastOkAt: lastOk ? lastOk.mtimeMs : null, total: entries.length };
}

function getField(obj, dotted) {
  if (!obj || typeof dotted !== 'string' || !dotted) return undefined;
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 自定义探针：path-exists / json-field / exec。返回 null 表示通过，否则返回失败描述。 */
function runCustomProbe(probe) {
  const kind = String(probe.kind || 'path-exists');
  if (kind === 'path-exists') {
    const target = String(probe.path || '');
    if (!target) return { detail: '探针缺少 path' };
    const exists = isFile(target) || isDir(target);
    const wantPresent = probe.expect !== 'absent';
    if (exists === wantPresent) return null;
    return {
      detail: wantPresent ? `路径不存在: ${target}` : `路径不应存在但存在: ${target}`,
      evidence: { path: target, exists, expect: wantPresent ? 'present' : 'absent' },
    };
  }
  if (kind === 'json-field') {
    const target = String(probe.path || '');
    const j = readJson(target);
    if (!j.ok) return { detail: `JSON 读取/解析失败: ${j.error}`, evidence: { path: target, error: j.error } };
    const val = getField(j.value, probe.field);
    if (probe.exists === false) {
      if (val === undefined || val === null) return null;
      return { detail: `字段 ${probe.field} 应缺失但存在: ${JSON.stringify(val)}`, evidence: { path: target, field: probe.field, value: val } };
    }
    if (probe.equals !== undefined) {
      if (val === probe.equals) return null;
      return { detail: `字段 ${probe.field}=${JSON.stringify(val)}，期望 ${JSON.stringify(probe.equals)}`, evidence: { path: target, field: probe.field, value: val, equals: probe.equals } };
    }
    if (probe.contains !== undefined) {
      const hay = JSON.stringify(val === undefined ? null : val);
      if (hay.includes(String(probe.contains))) return null;
      return { detail: `字段 ${probe.field} 不含 ${JSON.stringify(probe.contains)}（实际 ${hay.slice(0, 200)}）`, evidence: { path: target, field: probe.field, value: val } };
    }
    if (probe.regex !== undefined) {
      let rx = null;
      try { rx = new RegExp(String(probe.regex)); } catch (e) { return { detail: `探针正则非法: ${errMessage(e)}` }; }
      if (rx.test(String(val === undefined ? '' : val))) return null;
      return { detail: `字段 ${probe.field} 不匹配 /${probe.regex}/（实际 ${String(val).slice(0, 200)}）`, evidence: { path: target, field: probe.field, value: val } };
    }
    if (val === undefined || val === null || val === '') return { detail: `字段 ${probe.field} 缺失或为空`, evidence: { path: target, field: probe.field } };
    return null;
  }
  if (kind === 'exec') {
    const command = String(probe.command || '');
    if (!command) return { detail: '探针缺少 command' };
    const args = Array.isArray(probe.args) ? probe.args.map(String) : [];
    const timeout = Math.min(120000, Math.max(1000, Number(probe.timeoutMs) || 15000));
    const env2 = { ...process.env, ...(probe.env && typeof probe.env === 'object' ? probe.env : {}) };
    let out;
    try {
      out = spawnSync(command, args, { env: env2, timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 20 });
    } catch (e) {
      return { detail: `探针无法启动: ${errMessage(e)}` };
    }
    if (out.error) return { detail: `探针执行失败: ${errMessage(out.error)}` };
    const expectCode = Number.isFinite(Number(probe.expectExitCode)) ? Number(probe.expectExitCode) : 0;
    const stdout = String(out.stdout || '');
    if (probe.expectStdout) {
      let rx = null;
      try { rx = new RegExp(String(probe.expectStdout)); } catch (e) { return { detail: `expectStdout 正则非法: ${errMessage(e)}` }; }
      if (!rx.test(stdout)) {
        return { detail: `stdout 不匹配 /${probe.expectStdout}/（实际 ${stdout.slice(0, 200)}）`, evidence: { exitCode: out.status, stdout: stdout.slice(0, 400) } };
      }
    }
    if (out.status !== expectCode) {
      return {
        detail: `退出码 ${out.status}，期望 ${expectCode}${out.stderr ? `；stderr: ${String(out.stderr).slice(0, 300)}` : ''}`,
        evidence: { exitCode: out.status, stderr: String(out.stderr || '').slice(0, 400) },
      };
    }
    return null;
  }
  return { detail: `未知探针类型: ${kind}` };
}

/**
 * 宿主平面审查。
 * @param {object} env 与 scanner 共享的 env（需要 dshHome / dshRoot / hostVersion / profilesDir）
 * @param {object} opts { deep, managerLogLimit, probes }
 * @returns {{ findings: object[], stats: object }}
 */
export function runHostAudit(env, opts = {}) {
  const findings = [];
  const add = (f) => findings.push({ severity: 'medium', profile: PROFILE, source: 'mechanical', ...f });
  const stats = {
    installRoot: null, runtimeDir: null, payloadComplete: false, payloadSource: null,
    managerOps: 0, managerFailStreak: 0, managerFailStale: null, customProbes: 0, probeFailures: 0, deepProbed: false,
  };

  const installRoot = resolveInstallRoot(env);
  stats.installRoot = installRoot;
  // env.hostInstallRoot === false：调用方明确表示「本轮不涉及宿主安装树」（隔离夹具），跳过安装树而不是报未知；
  // DSH_HOME 平面的检查（plugin-manager 日志、profile 依赖落盘）仍然照跑。
  const installPlaneOff = installRoot === null && env && env.hostInstallRoot === false;
  if (!installRoot && !installPlaneOff) {
    add({
      rule: 'host-install-root-unknown', severity: 'info', target: env.dshRoot || '(未定位)',
      title: '未定位到 DSH 安装根，宿主安装树平面跳过',
      detail: '安装根需要从 .../resources/app/dsh 上溯得到；宿主版本与插件管理链路无法在本轮核对。可用 env.DSH_AUTOFIX_DSH_ROOT 显式指定。',
    });
  }

  const layout = runtimeLayout(installRoot);
  if (layout) {
    stats.runtimeDir = layout.runtimeDir;
    // 安装树是否完整（app 目录 + asar 至少有一个）
    if (!isDir(layout.appDsh) && !isFile(layout.appAsar) && !isDir(layout.appUnpacked)) {
      add({
        rule: 'host-app-tree-missing', severity: 'critical', target: layout.resources,
        title: '安装目录缺少应用本体（app / app.asar / app.asar.unpacked 都不存在）',
        detail: 'DSH 安装可能被中断或被杀软隔离；桌面端能启动就说明实际载入的是别处副本，需要核对安装路径。',
        evidence: { resources: layout.resources },
      });
    }

    const candidates = collectPayloadCandidates(env, layout);
    const complete = candidates.filter((c) => c.probe.complete);
    stats.payloadComplete = complete.length > 0;
    stats.payloadSource = complete.length > 0 ? complete[0].source : null;

    const runtimeDirExists = isDir(layout.runtimeDir);
    const primaryExists = isDir(layout.primaryRuntime);
    if (!runtimeDirExists) {
      add({
        rule: 'host-runtime-dir-missing', severity: 'high', target: layout.runtimeDir,
        title: '安装目录缺少 resources/runtime',
        detail: 'runtime 目录承载宿主自带的 node/pnpm/python，插件安装与 office 工具都依赖它。',
        evidence: { runtimeDir: layout.runtimeDir },
      });
    }

    if (!primaryExists) {
      const hint = complete.length > 0
        ? `本机 ${complete[0].dir} 有完整副本（来源 ${complete[0].source}），可建立目录联接直接复用`
        : '本机没有找到任何完整 payload 副本，需重装或从官方包补回 primary-runtime';
      add({
        rule: 'host-runtime-payload-missing', severity: 'critical', target: layout.primaryRuntime,
        title: '宿主 runtime payload 缺失（插件安装/更新/卸载会直接失败）',
        detail: `插件管理器用宿主自带 pnpm 执行安装：期望路径 ${layout.pnpmMjs} 不存在。${hint}`,
        evidence: { expected: layout.pnpmMjs, candidates: candidates.map((c) => ({ dir: c.dir, source: c.source, complete: c.probe.complete })).slice(0, 8) },
        repair: complete.length > 0 ? {
          rule: 'attach-runtime-payload', risk: 'low', policyConfirmable: true,
          params: { link: layout.primaryRuntime, source: complete[0].dir },
          description: `建立目录联接 ${layout.primaryRuntime} → ${complete[0].dir}（不复制 250MB+，可回滚）`,
        } : undefined,
      });
    } else {
      const cur = probePayload(layout.primaryRuntime);
      if (!cur.pnpmMjs) {
        add({
          rule: 'host-runtime-pnpm-missing', severity: 'high', target: layout.primaryRuntime,
          title: 'runtime payload 里没有 pnpm 入口',
          detail: `期望 ${layout.pnpmMjs}（或 dist/pnpm.mjs）存在；缺失时插件管理器必然在第一步失败。`,
          evidence: { dir: layout.primaryRuntime },
          repair: complete.length > 0 && realpathSafe(complete[0].dir) !== realpathSafe(layout.primaryRuntime) ? {
            rule: 'attach-runtime-payload', risk: 'medium', policyConfirmable: true,
            params: { link: layout.primaryRuntime, source: complete[0].dir, replaceIncomplete: true },
            description: `把不完整的 primary-runtime 换成指向 ${complete[0].dir} 的联接（当前目录先移入备份区）`,
          } : undefined,
        });
      }
      if (!cur.nodeDir) {
        add({
          rule: 'host-runtime-node-missing', severity: 'medium', target: layout.primaryRuntime,
          title: 'runtime payload 里没有 node 依赖目录',
          detail: '宿主自带的 node 运行时缺失，office/文档工具与部分子进程能力会失败。',
          evidence: { dir: layout.primaryRuntime },
        });
      }
      const m = cur.manifest || {};
      const hostVer = env.hostVersion || null;
      if (hostVer && m.desktopVersion && m.desktopVersion !== hostVer) {
        add({
          rule: 'host-runtime-version-drift', severity: 'low', target: layout.manifest,
          title: `runtime payload 版本与当前宿主不一致（payload ${m.desktopVersion} / 宿主 ${hostVer}）`,
          detail: '不是错误，但升级后 payload 未同步更新时，插件安装可能出现语义/依赖差异；记录以便排查。',
          evidence: { manifest: m, hostVersion: hostVer },
        });
      }
    }

    if (!isDir(layout.binDir)) {
      add({
        rule: 'host-runtime-bin-missing', severity: 'medium', target: layout.binDir,
        title: '缺少 resources/runtime/bin（命令行 dsh 的 PATH 依赖它）',
        detail: '桌面端内部插件管理不依赖该目录，但 dsh CLI 会把它加进 PATH；缺失时 CLI 可能找不到随包的 node/python。',
        evidence: { binDir: layout.binDir },
      });
    }
  }

  // plugin-manager 操作日志：连续失败条纹是「插件装不上」最直接的现场证据
  try {
    const scan = scanPluginManagerLogs(env.profilesDir, opts.managerLogLimit || 12);
    stats.managerOps = scan.total;
    stats.managerFailStreak = scan.streak;
    // 当前 runtime payload 就位时间：用 lstat 取「链接/目录自身」的时间，
    // 这样「补建联接修好之后」的失败条纹能被判成修复前的历史记录，而不是一直挂着 high。
    let runtimeReadyAt = null;
    if (installRoot) {
      try { runtimeReadyAt = fs.lstatSync(path.join(installRoot, 'resources', 'runtime', 'primary-runtime')).mtimeMs; } catch { runtimeReadyAt = null; }
    }
    if (scan.streak > 0) {
      const latest = scan.entries[0];
      const modMiss = /Cannot find module/i.test(latest.failure.signature);
      const storeMismatch = /UNEXPECTED_VIRTUAL_STORE/i.test(latest.failure.signature);
      const stale = runtimeReadyAt !== null && latest.mtimeMs < runtimeReadyAt;
      stats.managerFailStale = stale;
      add({
        rule: 'host-plugin-manager-failing',
        severity: stale ? 'medium' : (scan.streak >= 2 ? 'high' : 'medium'),
        target: latest.logFile,
        title: stale
          ? `插件管理器曾有 ${scan.streak} 次连续失败（都在当前 runtime 就位之前）`
          : `插件管理器最近 ${scan.streak} 次操作连续失败`,
        detail: `${latest.profile} 的最新操作 ${latest.op} 报：${latest.failure.signature}`
          + (scan.lastOkAt ? `；最近一次成功在 ${new Date(scan.lastOkAt).toISOString()}` : '；窗口内没有成功记录')
          + (modMiss ? '；错误是模块找不到，通常等于 runtime payload 路径不对（见宿主 runtime 相关条目）' : '')
          + (storeMismatch ? '；错误是 pnpm 虚拟存储位置不一致（node_modules 从别的盘或另一台机器拷来的典型后果），见同 profile 的 profile-pnpm-store-foreign' : '')
          + (stale ? `；这些失败早于当前 runtime payload 就位（${new Date(runtimeReadyAt).toISOString()}），属修复前的历史记录，不是现在的状态；判据请用一次真实的安装/更新结果或 deep 探针` : ''),
        evidence: {
          profile: latest.profile, op: latest.op, code: latest.failure.code || null,
          streak: scan.streak, stale, runtimeReadyAt: runtimeReadyAt === null ? null : new Date(runtimeReadyAt).toISOString(),
          sampleOps: scan.entries.slice(0, 5).map((e) => ({ op: e.op, at: new Date(e.mtimeMs).toISOString(), sig: e.failure ? e.failure.signature : null })),
        },
      });
    }
  } catch (e) {
    add({ rule: 'host-audit-degraded', severity: 'info', target: 'plugin-manager', title: '插件管理器日志扫描失败', detail: errMessage(e) });
  }

  // profile 声明了依赖但没有 node_modules：装/更/卸都会先重装依赖，等于每次都在空目录上跑
  for (const ent of safeReaddir(env.profilesDir)) {
    if (!ent.isDirectory() || isProbeProfileName(ent.name)) continue;
    const dir = path.join(env.profilesDir, ent.name);
    const pkgFile = path.join(dir, 'package.json');
    const j = readJson(pkgFile);
    if (!j.ok) continue;
    const deps = j.value && j.value.dependencies && typeof j.value.dependencies === 'object' ? Object.keys(j.value.dependencies) : [];
    if (deps.length === 0) continue;
    if (!isDir(path.join(dir, 'node_modules'))) {
      add({
        rule: 'profile-node-modules-missing', severity: 'high', profile: ent.name, target: path.join(dir, 'node_modules'),
        title: `profile ${ent.name} 声明了 ${deps.length} 个依赖但没有 node_modules`,
        detail: '该 profile 的插件都未落盘，宿主会整段跳过加载；插件管理器的任何写操作也要先完整重装依赖。',
        evidence: { profile: ent.name, deps: deps.slice(0, 10) },
      });
      continue;
    }
    const foreign = foreignVirtualStore(dir);
    if (foreign) {
      add({
        rule: 'profile-pnpm-store-foreign', severity: 'high', profile: ent.name, target: foreign.file,
        title: `profile ${ent.name} 的 pnpm 虚拟存储指向另一处（换盘/换机后整树拷贝的典型后果）`,
        detail: `node_modules/.modules.yaml 记录 virtualStoreDir=${foreign.declared}，而本 profile 期望 ${foreign.expected}。`
          + 'pnpm 在这种状态下会直接报 ERR_PNPM_UNEXPECTED_VIRTUAL_STORE，插件安装/更新/卸载都在第一步被拒。'
          + '处理方式（需人工执行，涉及重新下载）：删除该 profile 的 node_modules 后让宿主重装依赖，或把 .pnpm 指回本 profile。',
        evidence: { profile: ent.name, declared: foreign.declared, expected: foreign.expected },
      });
    }
  }

  // 可选深探针：真跑一次宿主 pnpm（证明链路可用，而不是路径看起来在）
  if (opts.deep && layout && isDir(layout.primaryRuntime)) {
    const cur = probePayload(layout.primaryRuntime);
    if (cur.pnpmMjs) {
      stats.deepProbed = true;
      try {
        const out = spawnSync(process.execPath, ['--expose-internals', cur.pnpmMjs, '--version'], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 20,
        });
        const ok = !out.error && out.status === 0 && /\d+\.\d+/.test(String(out.stdout || ''));
        if (!ok) {
          add({
            rule: 'host-pnpm-exec-broken', severity: 'high', target: cur.pnpmMjs,
            title: '宿主自带 pnpm 无法执行（路径在但跑不起来）',
            detail: `退出码 ${out.status}；stderr: ${String(out.stderr || out.error && out.error.message || '').slice(0, 300)}`,
            evidence: { exitCode: out.status, stdout: String(out.stdout || '').slice(0, 200), stderr: String(out.stderr || '').slice(0, 400) },
          });
        }
      } catch (e) {
        add({ rule: 'host-pnpm-exec-broken', severity: 'medium', target: cur.pnpmMjs, title: '宿主自带 pnpm 执行探针异常', detail: errMessage(e) });
      }
    }
  }

  // 数据驱动自定义探针：能力扩展点
  const probes = [
    ...(Array.isArray(env.hostProbes) ? env.hostProbes : []),
    ...(Array.isArray(opts.probes) ? opts.probes : []),
  ];
  for (const probe of probes) {
    if (!probe || typeof probe !== 'object' || typeof probe.id !== 'string' || !probe.id) continue;
    stats.customProbes += 1;
    let res = null;
    try { res = runCustomProbe(probe); }
    catch (e) { res = { detail: `探针异常: ${errMessage(e)}` }; }
    if (!res) continue;
    stats.probeFailures += 1;
    add({
      rule: `host-probe:${probe.id}`.slice(0, 90),
      severity: probe.severity || 'medium',
      target: String(probe.path || probe.command || probe.id),
      title: probe.title || `自定义宿主探针未通过: ${probe.id}`,
      detail: res.detail,
      evidence: res.evidence,
    });
  }

  return { findings, stats };
}
