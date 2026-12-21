import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@secretaryship/shared';

/**
 * 「白雪」彩蛋的封印文件。
 *
 * 设计目标：锁定时 models/ 里根本没有她，所以列表、托盘、/api/personas、
 * /personas/* 都碰不到；解锁时把封印文件解到 models/<id>/，之后她就是一个
 * 普通人格，不再需要任何 secret 标记或过滤逻辑。
 *
 * 文件格式（全部多字节整数都是大端）：
 *   magic 4B "SSV1" | version 1B | salt 16B | iv 12B | tag 16B | length 4B | ciphertext
 *
 * AES-256-GCM 的 Key 由「触发口令」经 scrypt 派生，所以口令本身不需要落盘；
 * config/secret.json 只保存口令的 SHA-256，用来判断这句话该不该触发解封。
 *
 * 这不是 DRM：知道口令的人就能解开，目的只是让翻安装目录的人看不到角色文件。
 */

const MAGIC = Buffer.from('SSV1', 'ascii');
const VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const LENGTH_BYTES = 4;
const HEADER_BYTES = MAGIC.length + 1 + SALT_BYTES + IV_BYTES + TAG_BYTES + LENGTH_BYTES;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export interface SecretDescriptor {
  version: number;
  id: string;
  name: string;
  /** 只有当前人格是这个 id 时，口令才生效 */
  from: string;
  /** 规范化口令的 SHA-256（十六进制），不保存口令原文 */
  triggerHash: string;
  /** 相对 rootDir 的封印文件路径 */
  archive: string;
}

export interface SecretFileInput {
  /** 相对人格目录的路径，例如 art/微笑.png */
  path: string;
  data: Buffer;
}

export interface SecretManifestEntry {
  path: string;
  size: number;
}

export interface SecretManifest {
  id: string;
  name: string;
  files: SecretManifestEntry[];
}

export interface SealedSecret {
  manifest: SecretManifest;
  files: Map<string, Buffer>;
}

/**
 * 口令归一化：NFC、小写、去掉空白与标点/符号。
 * 密封脚本和运行时必须使用同一套规则，否则同一句话会算出不同 Key。
 */
export function normalizeTrigger(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function triggerHash(text: string): string {
  return crypto.createHash('sha256').update(normalizeTrigger(text), 'utf8').digest('hex');
}

function deriveKey(phrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(normalizeTrigger(phrase), salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
}

/** 拒绝绝对路径、..、盘符和空路径段，避免解封时写出人格目录 */
function normalizeRelativePath(raw: string): string {
  const normalized = String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) throw new Error('封印内容包含空路径');
  if (/^[a-zA-Z]:/.test(normalized)) throw new Error('封印内容包含绝对路径');
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`封印内容包含非法路径：${raw}`);
  }
  return parts.join('/');
}

function buildAad(salt: Buffer, iv: Buffer, plainLength: number): Buffer {
  const aad = Buffer.alloc(MAGIC.length + 1 + SALT_BYTES + IV_BYTES + LENGTH_BYTES);
  MAGIC.copy(aad, 0);
  aad.writeUInt8(VERSION, MAGIC.length);
  salt.copy(aad, MAGIC.length + 1);
  iv.copy(aad, MAGIC.length + 1 + SALT_BYTES);
  aad.writeUInt32BE(plainLength, MAGIC.length + 1 + SALT_BYTES + IV_BYTES);
  return aad;
}

/**
 * 把一组文件封成一个 AES-256-GCM 单文件。
 * 明文布局：manifest 长度 4B | manifest JSON | 文件字节按 manifest 顺序拼接。
 * 文件字节不 base64，避免 40MB 变 53MB。
 */
export function sealSecretArchive(input: {
  id: string;
  name: string;
  phrase: string;
  files: SecretFileInput[];
}): Buffer {
  if (input.files.length === 0) throw new Error('没有可封印的文件');

  const seen = new Set<string>();
  const files: SecretManifestEntry[] = [];
  const dataParts: Buffer[] = [];
  for (const file of input.files) {
    const relative = normalizeRelativePath(file.path);
    if (seen.has(relative)) throw new Error(`封印内容有重复路径：${relative}`);
    seen.add(relative);
    files.push({ path: relative, size: file.data.length });
    dataParts.push(file.data);
  }

  const manifest: SecretManifest = { id: input.id, name: input.name, files };
  const manifestBuffer = Buffer.from(JSON.stringify(manifest), 'utf8');
  const manifestLength = Buffer.alloc(LENGTH_BYTES);
  manifestLength.writeUInt32BE(manifestBuffer.length, 0);
  const plain = Buffer.concat([manifestLength, manifestBuffer, ...dataParts]);
  if (plain.length > 0xffff_ffff) throw new Error('封印内容超过 4GB，当前格式不支持');

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const aad = buildAad(salt, iv, plain.length);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(input.phrase, salt), iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt8(VERSION, MAGIC.length);
  salt.copy(header, MAGIC.length + 1);
  iv.copy(header, MAGIC.length + 1 + SALT_BYTES);
  tag.copy(header, MAGIC.length + 1 + SALT_BYTES + IV_BYTES);
  header.writeUInt32BE(plain.length, MAGIC.length + 1 + SALT_BYTES + IV_BYTES + TAG_BYTES);

  return Buffer.concat([header, ciphertext]);
}

/** 解开封印文件；口令错误或文件被改动都会在 final() 里抛错 */
export function openSecretArchive(buffer: Buffer, phrase: string): SealedSecret {
  if (buffer.length < HEADER_BYTES) throw new Error('封印文件不完整');
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('这不是白雪的封印文件');

  const version = buffer.readUInt8(MAGIC.length);
  if (version !== VERSION) throw new Error(`封印文件版本不支持：${version}`);

  const saltStart = MAGIC.length + 1;
  const ivStart = saltStart + SALT_BYTES;
  const tagStart = ivStart + IV_BYTES;
  const lengthStart = tagStart + TAG_BYTES;
  const salt = buffer.subarray(saltStart, ivStart);
  const iv = buffer.subarray(ivStart, tagStart);
  const tag = buffer.subarray(tagStart, lengthStart);
  const plainLength = buffer.readUInt32BE(lengthStart);
  const ciphertext = buffer.subarray(HEADER_BYTES);
  if (ciphertext.length !== plainLength) throw new Error('封印文件长度不一致');

  const aad = buildAad(salt, iv, plainLength);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(phrase, salt), iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('口令不对，或者封印文件已损坏');
  }

  if (plain.length < LENGTH_BYTES) throw new Error('封印内容为空');
  const manifestLength = plain.readUInt32BE(0);
  const manifestStart = LENGTH_BYTES;
  const manifestEnd = manifestStart + manifestLength;
  if (manifestEnd > plain.length) throw new Error('封印内容清单不完整');

  let manifest: SecretManifest;
  try {
    manifest = JSON.parse(plain.subarray(manifestStart, manifestEnd).toString('utf8')) as SecretManifest;
  } catch {
    throw new Error('封印内容清单不是合法 JSON');
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files)) {
    throw new Error('封印内容清单结构不对');
  }
  if (typeof manifest.id !== 'string' || typeof manifest.name !== 'string') {
    throw new Error('封印内容缺少 id / name');
  }

  const files = new Map<string, Buffer>();
  let offset = manifestEnd;
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') throw new Error('封印内容清单条目不对');
    const relative = normalizeRelativePath(entry.path);
    if (!Number.isInteger(entry.size) || entry.size < 0) {
      throw new Error(`封印内容大小不合法：${relative}`);
    }
    const end = offset + entry.size;
    if (end > plain.length) throw new Error(`封印内容被截断：${relative}`);
    if (files.has(relative)) throw new Error(`封印内容重复：${relative}`);
    files.set(relative, plain.subarray(offset, end));
    offset = end;
  }
  if (offset !== plain.length) throw new Error('封印内容有多余字节');

  return { manifest, files };
}

/**
 * 读 config/secret.json。文件不存在 = 这个版本没埋彩蛋，功能整体关闭。
 * 只接受 SHA-256 十六进制，避免配置里出现口令原文。
 */
export function loadSecretDescriptor(configPath: string, log?: Logger): SecretDescriptor | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<SecretDescriptor>;
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const from = typeof parsed.from === 'string' ? parsed.from.trim() : '';
    const trigger = typeof parsed.triggerHash === 'string' ? parsed.triggerHash.trim().toLowerCase() : '';
    const archive = typeof parsed.archive === 'string' ? parsed.archive.trim() : '';
    if (!id || !name || !from || !archive) throw new Error('缺少 id / name / from / archive');
    if (!/^[a-f0-9]{64}$/.test(trigger)) throw new Error('triggerHash 必须是 64 位十六进制');
    return {
      version: Number.isInteger(parsed.version) ? Number(parsed.version) : 1,
      id,
      name,
      from,
      triggerHash: trigger,
      archive,
    };
  } catch (err) {
    log?.warn('config/secret.json 无法解析，彩蛋已禁用', err);
    return undefined;
  }
}

export interface SecretVaultOptions {
  rootDir: string;
  modelsDir: string;
  descriptor: SecretDescriptor;
  log: Logger;
}

export interface SecretUnlockResult {
  id: string;
  name: string;
  dir: string;
  /** false = 之前已经解封过，本次只确认目录存在 */
  extracted: boolean;
}

function backupStamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 封印的运行时入口：判断口令、解密、原子解到 models/<id>/。
 * 解锁后保留封印文件，所以误删角色目录还能再解一次。
 */
export class SecretVault {
  constructor(private readonly options: SecretVaultOptions) {}

  get descriptor(): SecretDescriptor {
    return this.options.descriptor;
  }

  get archivePath(): string {
    return path.resolve(this.options.rootDir, this.options.descriptor.archive);
  }

  get targetDir(): string {
    return path.join(this.options.modelsDir, this.options.descriptor.id);
  }

  matchesTrigger(text: string): boolean {
    const expected = this.options.descriptor.triggerHash;
    if (!expected) return false;
    const actual = triggerHash(text);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  }

  isUnlocked(): boolean {
    return fs.existsSync(path.join(this.targetDir, 'persona.json'));
  }

  /** 封印文件在不在。彩蛋内容没随包带上时，口令应静默回退成普通对话。 */
  hasArchive(): boolean {
    return fs.existsSync(this.archivePath);
  }

  async unlock(phrase: string): Promise<SecretUnlockResult> {
    const { descriptor, log } = this.options;
    if (!this.matchesTrigger(phrase)) throw new Error('这句口令不对');

    if (this.isUnlocked()) {
      return { id: descriptor.id, name: descriptor.name, dir: this.targetDir, extracted: false };
    }

    let sealedBuffer: Buffer;
    try {
      sealedBuffer = await fsp.readFile(this.archivePath);
    } catch {
      throw new Error(`封印文件不在：${this.archivePath}`);
    }
    const sealed = openSecretArchive(sealedBuffer, phrase);
    if (sealed.manifest.id !== descriptor.id) {
      throw new Error('封印内容与 config/secret.json 的 id 不一致');
    }
    if (sealed.manifest.name !== descriptor.name) {
      throw new Error('封印内容与 config/secret.json 的 name 不一致');
    }

    await fsp.mkdir(this.options.modelsDir, { recursive: true });
    const tempDir = path.join(
      this.options.modelsDir,
      `.${descriptor.id}.tmp-${process.pid}-${Date.now().toString(36)}`,
    );

    try {
      await fsp.mkdir(tempDir, { recursive: true });
      const prefix = tempDir.endsWith(path.sep) ? tempDir : `${tempDir}${path.sep}`;
      for (const [relative, data] of sealed.files) {
        const target = path.resolve(tempDir, relative);
        if (!target.startsWith(prefix)) throw new Error(`封印内容试图写到目录外：${relative}`);
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, data);
      }
      if (!fs.existsSync(path.join(tempDir, 'persona.json'))) {
        throw new Error('封印内容缺少 persona.json');
      }

      if (fs.existsSync(this.targetDir)) {
        if (fs.existsSync(path.join(this.targetDir, 'persona.json'))) {
          log.info(`「${descriptor.name}」已经解封过，跳过重复解压`);
          return { id: descriptor.id, name: descriptor.name, dir: this.targetDir, extracted: false };
        }
        const backupDir = path.join(this.options.modelsDir, '_backup');
        await fsp.mkdir(backupDir, { recursive: true });
        const backup = path.join(backupDir, `${descriptor.id}-${backupStamp()}`);
        await fsp.rename(this.targetDir, backup);
        log.warn(`「${descriptor.name}」的目录不完整，已备份到 ${backup}`);
      }

      await fsp.rename(tempDir, this.targetDir);
      log.info(`封印已解开：「${descriptor.name}」→ ${this.targetDir}`);
      return { id: descriptor.id, name: descriptor.name, dir: this.targetDir, extracted: true };
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
