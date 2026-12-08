import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defaultAntigravityDir } from './agy-windows.js';
import { defaultBaseDir, runsDirOf } from './runs-store.js';
import type {
  CodexEffort, ConfigPayload, MonitorConfig, MonitorTarget, ProviderCatalogEntry, ProviderModelOption,
  WorkbuddyEffort, WorkbuddyModelOption,
} from './types.js';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const EFFORTS = new Set<unknown>(['low', 'medium', 'high', 'xhigh'] satisfies CodexEffort[]);
const WORKBUDDY_EFFORTS = new Set<unknown>([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
] satisfies WorkbuddyEffort[]);
const MAX_CONFIG_BYTES = 32768;
const MAX_CLIENT_SUGGESTION_BYTES = 1024 * 1024;
const MAX_META_SUGGESTION_BYTES = 256 * 1024;
const MAX_HISTORY_SCAN_FILES = 200;

export function getDefaultConfig(target: MonitorTarget): MonitorConfig {
  if (target === 'codex') {
    return { workModel: 'gpt-6.2-sol', reviewModel: 'gpt-6.2-astra', effort: 'high' };
  }
  if (target === 'workbuddy') {
    return { workModel: 'hy4flash-free', reviewModel: 'hy4flash-free', effort: 'high' };
  }
  return { workModel: 'deepseek-v4.1-flash', reviewModel: 'deepseek-v4-pro', provider: '', workProvider: '', reviewProvider: '' };
}

function isSafeName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_NAME.test(value);
}

function isProvider(value: unknown): value is string {
  return value === '' || isSafeName(value);
}

function isEffort(value: unknown): value is CodexEffort {
  return EFFORTS.has(value);
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function validateAndNormalizeConfig(target: MonitorTarget, input: unknown): MonitorConfig {
  const raw = fields(input);
  const workModel = typeof raw.workModel === 'string' ? raw.workModel.trim() : '';
  const reviewModel = typeof raw.reviewModel === 'string' ? raw.reviewModel.trim() : '';
  if (!isSafeName(workModel)) throw new Error('工作模型名称为空或包含非法字符，长度须为 1 至 120 个字符。');
  if (!isSafeName(reviewModel)) throw new Error('审查模型名称为空或包含非法字符，长度须为 1 至 120 个字符。');

  if (target === 'codex') {
    if (!isEffort(raw.effort)) throw new Error('推理强度必须为 low、medium、high 或 xhigh。');
    return { workModel, reviewModel, effort: raw.effort };
  }
  if (target === 'workbuddy') {
    if (!WORKBUDDY_EFFORTS.has(raw.effort)) {
      throw new Error('推理强度必须为 minimal、low、medium、high、xhigh 或 max。');
    }
    return { workModel, reviewModel, effort: raw.effort as WorkbuddyEffort };
  }

  const provider = raw.provider === undefined ? '' : raw.provider;
  if (!isProvider(provider)) throw new Error('服务商名称包含非法字符或超过 120 个字符。');
  const workProvider = raw.workProvider === undefined ? provider : raw.workProvider;
  const reviewProvider = raw.reviewProvider === undefined ? provider : raw.reviewProvider;
  if (!isProvider(workProvider)) throw new Error('工作服务商名称包含非法字符或超过 120 个字符。');
  if (!isProvider(reviewProvider)) throw new Error('审查服务商名称包含非法字符或超过 120 个字符。');
  return { workModel, reviewModel, provider: workProvider, workProvider, reviewProvider };
}

function statIfExists(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function readRegularFile(path: string, maxBytes?: number): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, flags);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return;
      if (maxBytes === undefined) return readFileSync(fd, 'utf8');
      if (stat.size > maxBytes) return;

      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length <= maxBytes) return buffer.toString('utf8', 0, length);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readJsonFields(path: string, maxBytes?: number): Record<string, unknown> {
  try {
    return fields(JSON.parse(readRegularFile(path, maxBytes) ?? 'null'));
  } catch {
    return {};
  }
}

export function loadConfig(target: MonitorTarget, baseDir = defaultBaseDir(target)): MonitorConfig {
  const defaults = getDefaultConfig(target);
  const directory = resolve(baseDir);
  try {
    if (!lstatSync(directory).isDirectory()) return defaults;
  } catch {
    return defaults;
  }

  const raw = readJsonFields(join(directory, 'config.json'), MAX_CONFIG_BYTES);
  const workModel = isSafeName(raw.workModel) ? raw.workModel : defaults.workModel;
  const reviewModel = isSafeName(raw.reviewModel) ? raw.reviewModel : defaults.reviewModel;
  if (target === 'codex') {
    return { workModel, reviewModel, effort: isEffort(raw.effort) ? raw.effort : defaults.effort };
  }
  if (target === 'workbuddy') {
    return {
      workModel,
      reviewModel,
      effort: WORKBUDDY_EFFORTS.has(raw.effort) ? raw.effort as WorkbuddyEffort : defaults.effort,
    };
  }
  const provider = isProvider(raw.provider) ? raw.provider : defaults.provider;
  const workProvider = raw.workProvider === undefined ? provider : raw.workProvider;
  const reviewProvider = raw.reviewProvider === undefined ? provider : raw.reviewProvider;
  const finalWorkProvider = isProvider(workProvider) ? workProvider : '';
  return {
    workModel,
    reviewModel,
    provider: finalWorkProvider,
    workProvider: finalWorkProvider,
    reviewProvider: isProvider(reviewProvider) ? reviewProvider : '',
  };
}

function canonicalizePath(targetPath: string): string {
  let current = resolve(targetPath);
  const missing: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const realRoot = canonicalizePath(rootDir);
  const realCand = canonicalizePath(candidatePath);
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const a = caseFold ? realRoot.toLowerCase() : realRoot;
  const b = caseFold ? realCand.toLowerCase() : realCand;
  const rel = relative(a, b);
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) {
    return true;
  }
  // Also match by real filesystem device+inode across existing ancestors (handles case-insensitive / mount aliases).
  try {
    const rootStat = lstatSync(realRoot);
    let cur = realCand;
    while (true) {
      try {
        const st = lstatSync(cur);
        if (st.dev === rootStat.dev && st.ino === rootStat.ino) return true;
      } catch {
        // Walk up past non-existent tail components.
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // Protected root does not exist on disk yet; string check above already covers it.
  }
  return false;
}

function normalizeForCompare(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSameDir(candidate: string, protectedRoot: string): boolean {
  const realCand = canonicalizePath(candidate);
  const realRoot = canonicalizePath(protectedRoot);
  if (normalizeForCompare(realCand) === normalizeForCompare(realRoot)) return true;
  try {
    const a = lstatSync(realCand);
    const b = lstatSync(realRoot);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function protectedNativeDirs(clientHomeDir?: string): { subtrees: string[]; exactOnly: string[] } {
  const home = homedir();
  const raw = [
    join(home, '.gemini', 'antigravity'),
    defaultAntigravityDir(),
    join(home, '.codex'),
    process.env.CODEX_HOME,
    join(home, '.dsh'),
    process.env.DSH_HOME,
    join(home, '.codebuddy'),
    process.env.CODEBUDDY_HOME,
    join(home, '.workbuddy'),
    join(home, '.workbuddy-ai'),
    clientHomeDir,
  ];
  const homePath = canonicalizePath(home);
  const subtrees = new Set<string>();
  const exactOnly = new Set<string>();
  for (const dir of raw) {
    if (typeof dir !== 'string' || dir.length === 0) continue;
    const canon = canonicalizePath(dir);
    // If an env var or clientHomeDir explicitly points at $HOME or filesystem root,
    // reject exact overlap without blocking normal subdirectories like ~/.ask-workbuddy.
    if (normalizeForCompare(canon) === normalizeForCompare(homePath) || canon === dirname(canon)) {
      exactOnly.add(canon);
    } else {
      subtrees.add(canon);
    }
  }
  return { subtrees: [...subtrees], exactOnly: [...exactOnly] };
}

function assertNotProtectedDir(directory: string, clientHomeDir?: string): void {
  const { subtrees, exactOnly } = protectedNativeDirs(clientHomeDir);
  for (const root of subtrees) {
    if (isInsideDir(directory, root)) {
      throw new Error('拒绝写入或修改受保护的原生配置目录。');
    }
  }
  for (const root of exactOnly) {
    if (isSameDir(directory, root)) {
      throw new Error('拒绝写入或修改受保护的原生配置目录。');
    }
  }
}

function assertWritableConfigPath(directory: string, configPath: string, clientHomeDir?: string): void {
  assertNotProtectedDir(directory, clientHomeDir);
  if (!lstatSync(directory).isDirectory()) throw new Error('配置目录必须是真实目录。');
  const cfgStat = statIfExists(configPath);
  if (cfgStat?.isSymbolicLink()) throw new Error('配置文件不能是符号链接。');
  if (cfgStat && !cfgStat.isFile()) throw new Error('配置文件路径必须是普通文件。');
}

export function saveConfig(
  target: MonitorTarget,
  input: unknown,
  baseDir = defaultBaseDir(target),
  clientHomeDir?: string,
): ConfigPayload {
  const config = validateAndNormalizeConfig(target, input);
  const directory = resolve(baseDir);
  const configPath = join(directory, 'config.json');
  assertNotProtectedDir(directory, clientHomeDir);
  const existingDir = statIfExists(directory);
  if (!existingDir) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  assertWritableConfigPath(directory, configPath, clientHomeDir);

  const tempPath = join(directory, `.config.tmp.${process.pid}.${randomUUID()}`);
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config, null, 2) + '\n', 'utf8');
    } finally {
      closeSync(fd);
    }
    if (process.platform !== 'win32') chmodSync(tempPath, 0o600);
    assertWritableConfigPath(directory, configPath, clientHomeDir);
    renameSync(tempPath, configPath);
  } finally {
    rmSync(tempPath, { force: true });
  }

  return configPayload(target, config, baseDir, clientHomeDir);
}

export function resetConfig(
  target: MonitorTarget,
  baseDir = defaultBaseDir(target),
  clientHomeDir?: string,
): ConfigPayload {
  const directory = resolve(baseDir);
  const configPath = join(directory, 'config.json');
  assertNotProtectedDir(directory, clientHomeDir);
  const dirStat = statIfExists(directory);
  if (dirStat) {
    if (!dirStat.isDirectory()) throw new Error('配置目录必须是真实目录。');
    const cfgStat = statIfExists(configPath);
    if (cfgStat) {
      if (cfgStat.isSymbolicLink()) throw new Error('配置文件不能是符号链接。');
      if (!cfgStat.isFile()) throw new Error('配置文件路径必须是普通文件。');
      try {
        unlinkSync(configPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return configPayload(target, getDefaultConfig(target), baseDir, clientHomeDir);
}

function addSuggestion(values: Set<string>, value: unknown): void {
  if (isSafeName(value)) values.add(value);
}

function addCatalogModels(models: Set<string>, path: string, limit?: number): void {
  const catalog = readJsonFields(path, MAX_CLIENT_SUGGESTION_BYTES).models;
  if (!Array.isArray(catalog)) return;
  for (const entry of catalog.slice(0, limit)) {
    const { slug, id } = fields(entry);
    addSuggestion(models, isSafeName(slug) ? slug : id);
  }
}

const WORKBUDDY_FALLBACK_MODELS: WorkbuddyModelOption[] = [
  { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00 credits' },
  { id: 'hy4std', name: 'Hy4 std' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
  { id: 'glm-5.4', name: 'GLM 5.4' },
  { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
  { id: 'minimax-m4', name: 'MiniMax M4' },
];

const WORKBUDDY_SENSITIVE_FILE = /token|auth|secret|cookie|cred|key/i;

function readWorkbuddyModels(clientHomeDir: string): WorkbuddyModelOption[] {
  const root = join(clientHomeDir, 'local_storage');
  let files: string[];
  try {
    if (!lstatSync(root).isDirectory()) return [];
    files = readdirSync(root).filter((file) => (
      /^entry_.*\.info$/i.test(file) && !WORKBUDDY_SENSITIVE_FILE.test(file)
    )).sort();
  } catch {
    return [];
  }

  const result: WorkbuddyModelOption[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const path = join(root, file);
    const text = readRegularFile(path, MAX_CLIENT_SUGGESTION_BYTES);
    if (!text) continue;
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      continue;
    }

    const found: WorkbuddyModelOption[] = [];
    const pushModels = (modelArray: unknown): void => {
      if (!Array.isArray(modelArray)) return;
      for (const rawModel of modelArray) {
        const model = fields(rawModel);
        if (!isSafeName(model.id)) continue;
        // Image/video generation models have no credits/vendor and are not chat models.
        if (model.credits === undefined && model.vendor === undefined) continue;
        const option: WorkbuddyModelOption = {
          id: model.id,
          name: typeof model.name === 'string' && model.name.trim()
            ? model.name.trim().slice(0, 120)
            : model.id,
        };
        if (typeof model.credits === 'string') option.credits = model.credits;
        found.push(option);
        if (found.length >= 200) return;
      }
    };
    const visit = (node: unknown, depth: number): void => {
      if (depth > 12 || found.length >= 200) return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const record = fields(node);
      if (Array.isArray(record.data)) {
        for (const dataEntry of record.data) {
          pushModels(fields(dataEntry).models);
        }
      } else if (record.data && typeof record.data === 'object') {
        pushModels(fields(record.data).models);
      }
      for (const value of Object.values(record)) visit(value, depth + 1);
    };
    visit(data, 0);

    for (const option of found) {
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      result.push(option);
    }
  }
  return result;
}

function* yamlEntries(lines: string[], indent = lines[0]?.search(/[^ ]/) ?? 0) {
  for (let start = 0; start < lines.length;) {
    const line = lines[start];
    if (line.search(/[^ ]/) !== indent) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && lines[end].search(/[^ ]/) > indent) end++;
    yield { head: line.slice(indent), body: lines.slice(start + 1, end), indent };
    start = end;
  }
}

function* yamlItems(lines: string[], indent?: number) {
  for (const entry of yamlEntries(lines, indent)) {
    const match = /^(- +)(\S.*)$/.exec(entry.head);
    if (match) yield { head: match[2], body: entry.body, fieldIndent: entry.indent + match[1].length };
  }
}

function yamlScalar(raw: string): string {
  const value = raw.trim();
  const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:[ \t]+#.*)?$/.exec(value);
  if (quoted) return (quoted[1]?.replace(/\\(["\\])/g, '$1') ?? quoted[2].replace(/''/g, "'")).trim();
  return value.replace(/(?:^|[ \t]+)#.*$/, '').trim();
}

function yamlValue(head: string, key: string): string | undefined {
  if (!head.startsWith(`${key}:`)) return;
  const raw = head.slice(key.length + 1);
  if (raw === '' || /^[ \t]/.test(raw)) return yamlScalar(raw);
}

function yamlField(lines: string[], key: string, indent?: number) {
  for (const { head, body } of yamlEntries(lines, indent)) {
    const value = yamlValue(head, key);
    if (value !== undefined) return { value, body };
  }
}

function yamlBody(lines: string[], key: string, indent?: number): string[] {
  const field = yamlField(lines, key, indent);
  return field?.value === '' ? field.body : [];
}

function yamlModels(lines: string[]): ProviderModelOption[] {
  const models: ProviderModelOption[] = [];
  for (const { head, body, fieldIndent } of yamlItems(lines)) {
    const id = yamlValue(head, 'id') ?? yamlField(body, 'id', fieldIndent)?.value;
    if (!isSafeName(id)) continue;
    const name = yamlValue(head, 'name') ?? yamlField(body, 'name', fieldIndent)?.value;
    models.push({ id, name: name?.slice(0, 120) || id });
  }
  return models;
}

function mergeProvider(
  catalog: Map<string, ProviderCatalogEntry>,
  id: string,
  displayName: string,
  models: ProviderModelOption[],
): void {
  let provider = catalog.get(id);
  if (!provider) {
    provider = { id, displayName: displayName.slice(0, 120) || id, models: [] };
    catalog.set(id, provider);
  }
  const modelIds = new Set(provider.models.map((model) => model.id));
  for (const model of models) {
    if (modelIds.has(model.id)) continue;
    modelIds.add(model.id);
    provider.models.push(model);
  }
}

function readDshDesktopCatalog(
  patch: string,
  catalog: Map<string, ProviderCatalogEntry>,
  disabledProviders: Set<string>,
): ConfigPayload['desktopDefault'] {
  const lines = patch.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$/.test(line));
  let desktopDefault: ConfigPayload['desktopDefault'];
  for (const { head, body, fieldIndent } of yamlItems(lines, 0)) {
    const id = yamlValue(head, 'id');
    switch (id) {
      case 'agent-default-model': {
        const config = yamlBody(body, 'config', fieldIndent);
        const provider = yamlField(config, 'provider')?.value;
        const model = yamlField(config, 'model')?.value;
        if (!desktopDefault && isSafeName(provider) && isSafeName(model)) desktopDefault = { provider, model };
        break;
      }
      case 'dsh-connect-workbuddy': {
        const config = yamlBody(body, 'config', fieldIndent);
        const regions = yamlBody(config, 'regions');
        for (const region of yamlEntries(regions)) {
          const cn = yamlValue(region.head, 'cn') === '';
          if (!cn && yamlValue(region.head, 'global') !== '') continue;
          const providerId = cn ? 'workbuddy' : 'workbuddy-global';
          if (yamlField(region.body, 'enabled')?.value === 'false') {
            disabledProviders.add(providerId);
            continue;
          }
          mergeProvider(
            catalog, providerId, cn ? 'WorkBuddy (CN)' : 'WorkBuddy Global',
            yamlModels(yamlBody(region.body, 'lastCatalog')),
          );
        }
        break;
      }
      case 'llm-pi-ai': {
        const config = yamlBody(body, 'config', fieldIndent);
        for (const provider of yamlEntries(yamlBody(config, 'providers'))) {
          const key = /^(.+?):(?:[ \t]+#.*|[ \t]*)$/.exec(provider.head);
          const providerId = key && yamlScalar(key[1]);
          if (!isSafeName(providerId)) continue;
          const displayName = yamlField(provider.body, 'displayName')?.value || providerId;
          mergeProvider(catalog, providerId, displayName, yamlModels(yamlBody(provider.body, 'models')));
        }
        break;
      }
      case 'llm-deepseek':
      case 'llm-deepseek-account': {
        const config = yamlBody(body, 'config', fieldIndent);
        mergeProvider(catalog, 'deepseek-official', 'DeepSeek 官方', yamlModels(yamlBody(config, 'models')));
        break;
      }
    }
  }
  return desktopDefault;
}

function addDshFallbacks(catalog: Map<string, ProviderCatalogEntry>, disabledProviders: Set<string>): void {
  const fallbacks = [
    { id: 'workbuddy', displayName: 'WorkBuddy (CN)', models: ['deepseek-v4.1-flash', 'deepseek-v4-pro'] },
    { id: 'deepseek-official', displayName: 'DeepSeek 官方', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  ];
  for (const { id, displayName, models } of fallbacks) {
    if (disabledProviders.has(id)) continue;
    if (!catalog.get(id)?.models.length) {
      mergeProvider(catalog, id, displayName, models.map((model) => ({ id: model, name: model })));
    }
  }
}

function historyFiles(baseDir: string, runsDir: string): string[] {
  try {
    if (!lstatSync(resolve(baseDir)).isDirectory() || !lstatSync(runsDir).isDirectory()) return [];
    return readdirSync(runsDir)
      .filter((file) => file.endsWith('.meta.json'))
      .sort()
      .slice(-MAX_HISTORY_SCAN_FILES);
  } catch {
    return [];
  }
}

export function discoverSuggestions(
  target: MonitorTarget,
  baseDir: string,
  clientHomeDir = target === 'codex'
    ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : target === 'workbuddy'
      ? process.env.CODEBUDDY_HOME || join(homedir(), '.codebuddy')
      : process.env.DSH_HOME || join(homedir(), '.dsh'),
): Pick<ConfigPayload, 'suggestedModels' | 'suggestedProviders' | 'providerCatalog' | 'desktopDefault' | 'workbuddyModels'> {
  const models = new Set(target === 'codex'
    ? ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-sol-sale', 'gpt-6.2-astra-sale']
    : target === 'workbuddy' ? [] : ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-flash']);
  const catalog = new Map<string, ProviderCatalogEntry>();
  const disabledProviders = new Set<string>();
  let desktopDefault: ConfigPayload['desktopDefault'];
  let workbuddyModels: WorkbuddyModelOption[] | undefined;

  if (target === 'codex') {
    addCatalogModels(models, join(clientHomeDir, 'cc-switch-model-catalog.json'));
    addCatalogModels(models, join(clientHomeDir, 'models_cache.json'), 20);
    const toml = readRegularFile(join(clientHomeDir, 'config.toml'), MAX_CLIENT_SUGGESTION_BYTES) ?? '';
    for (const match of toml.matchAll(/^[ \t]*model[ \t]*=[ \t]*"([^"\r\n]*)"[ \t]*(?:#[^\r\n]*)?\r?$/gm)) {
      addSuggestion(models, match[1]);
    }
  } else if (target === 'workbuddy') {
    workbuddyModels = readWorkbuddyModels(clientHomeDir);
    if (workbuddyModels.length === 0) workbuddyModels = [...WORKBUDDY_FALLBACK_MODELS];
    for (const model of workbuddyModels) models.add(model.id);
  } else {
    const patch = readRegularFile(join(clientHomeDir, 'profiles', 'desktop', 'cordis.patch.yml'), MAX_CLIENT_SUGGESTION_BYTES) ?? '';
    desktopDefault = readDshDesktopCatalog(patch, catalog, disabledProviders);
    addDshFallbacks(catalog, disabledProviders);
  }

  const historyModels = new Set<string>();
  const runsDir = runsDirOf(baseDir);
  for (const file of historyFiles(baseDir, runsDir)) {
    const meta = readJsonFields(join(runsDir, file), MAX_META_SUGGESTION_BYTES);
    if (meta.target !== target) continue;
    addSuggestion(historyModels, meta.model);
    if (target === 'dsh' && isSafeName(meta.provider) && !disabledProviders.has(meta.provider)) {
      const entries = isSafeName(meta.model) ? [{ id: meta.model, name: meta.model }] : [];
      mergeProvider(catalog, meta.provider, meta.provider, entries);
    }
  }

  const providerCatalog = [...catalog.values()];
  for (const provider of providerCatalog) {
    for (const model of provider.models) models.add(model.id);
  }
  for (const model of historyModels) models.add(model);
  if (target === 'workbuddy') {
    for (const model of historyModels) {
      if (!workbuddyModels!.some((entry) => entry.id === model)) {
        workbuddyModels!.push({ id: model, name: model });
      }
    }
    return { suggestedModels: [...models], workbuddyModels };
  }
  if (target === 'codex') return { suggestedModels: [...models] };
  return {
    suggestedModels: [...models],
    suggestedProviders: [...catalog.keys()],
    providerCatalog,
    ...(desktopDefault ? { desktopDefault } : {}),
  };
}

function configPayload(
  target: MonitorTarget,
  config: MonitorConfig,
  baseDir: string,
  clientHomeDir?: string,
): ConfigPayload {
  return {
    target,
    config,
    defaults: getDefaultConfig(target),
    ...discoverSuggestions(target, baseDir, clientHomeDir),
    configPath: join(baseDir, 'config.json'),
  };
}

export function getConfigPayload(
  target: MonitorTarget,
  baseDir = defaultBaseDir(target),
  clientHomeDir?: string,
): ConfigPayload {
  const directory = resolve(baseDir);
  const configPath = join(directory, 'config.json');
  const cfgStat = statIfExists(configPath);
  if (cfgStat?.isFile() && cfgStat.size <= MAX_CONFIG_BYTES) {
    let fd: number;
    try {
      fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT') {
        throw new Error(`配置文件不可读取（${code}），已阻止用默认值覆盖原配置。`);
      }
      fd = -1;
    }
    if (fd >= 0) closeSync(fd);
  }
  return configPayload(target, loadConfig(target, baseDir), baseDir, clientHomeDir);
}
