import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  describeReject,
  sniffImageMediaType,
  toImageAttachment,
  SUPPORTED_IMAGE_TYPES,
  type AttachmentLimits,
} from "../src/core/attachments.js";
import { buildUserMessage } from "../src/core/agent.js";
import type { Attachment } from "../src/core/attachments.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseCdnAesKey, buildCdnDownloadUrl, fetchCdnMedia } from "../src/channels/ilink-protocol.js";

/** 各格式的 magic number 前缀,后面补足够长度即可。 */
const MAGIC: Record<string, number[]> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff, 0xe0],
  "image/gif": [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  "image/webp": [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
};

function sample(type: string, extra = 32): Buffer {
  return Buffer.concat([Buffer.from(MAGIC[type]!), Buffer.alloc(extra, 7)]);
}

/** 测试用的上限。业务默认值在 SETTING_SCHEMA 里,这里只要一个稳定的已知值。 */
const LIMITS: AttachmentLimits = { maxImageBytes: 3_500_000, maxImagesPerTurn: 4 };

/** 组装后的 content block 数组。带附件的回合永远走数组分支,不会是裸字符串。 */
type Blocks = Exclude<SDKUserMessage["message"]["content"], string>;

function blocksOf(prompt: string, attachments: readonly Attachment[]): Blocks {
  const content = buildUserMessage(prompt, attachments).message.content;
  assert.ok(Array.isArray(content), "带附件时 content 应该是 block 数组");
  return content;
}

// --- 格式嗅探 ---

test("四种受支持格式都能从字节认出来", () => {
  for (const type of SUPPORTED_IMAGE_TYPES) {
    assert.equal(sniffImageMediaType(sample(type)), type, `${type} 没认出来`);
  }
});

test("拒绝未知格式、被截断的图片头和 RIFF 音频", () => {
  for (const invalid of [
    Buffer.alloc(0), Buffer.from("这不是图片"), Buffer.from("BM12345678"),
    Buffer.from([0x89, 0x50]), Buffer.from("RIFF"), Buffer.from("RIFF0000WAVE"),
  ]) {
    assert.equal(sniffImageMediaType(invalid), undefined, invalid.toString("hex"));
  }
});

// --- 附件构造与校验 ---

test("合格图片转成附件,base64 可原样还原", () => {
  const bytes = sample("image/png");
  const result = toImageAttachment(bytes, LIMITS);
  assert.ok(result.ok);
  assert.equal(result.attachment.mediaType, "image/png");
  assert.equal(result.attachment.bytes, bytes.length);
  assert.deepEqual(Buffer.from(result.attachment.data, "base64"), bytes);
});

test("大小限制来自配置，优先于格式检查，提示包含实际大小和上限", () => {
  const bytes = sample("image/png", 2_000_000);
  assert.ok(toImageAttachment(bytes, LIMITS).ok);
  const tight = { ...LIMITS, maxImageBytes: 1_000_000 };
  for (const data of [bytes, Buffer.alloc(2_000_000)]) {
    const result = toImageAttachment(data, tight);
    assert.ok(!result.ok);
    assert.equal(result.reject.reason, "too-large");
    const text = describeReject(result.reject);
    assert.match(text, /2\.0MB/);
    assert.match(text, /1\.0MB/);
  }
  assert.ok(describeReject({ reason: "unsupported-format" }).length > 0);
});

// --- Agent 侧的消息组装 ---

test("只发图不发字时不产生空 text block(模型侧会拒绝空块)", () => {
  const att = toImageAttachment(sample("image/gif"), LIMITS);
  assert.ok(att.ok);
  for (const blank of ["", "   ", "\n\t "]) {
    const content = blocksOf(blank, [att.attachment]);
    assert.equal(content.length, 1, `"${blank}" 不该产生第二个 block`);
    assert.equal(content[0]?.type, "image");
  }
});

test("多图按原顺序生成 SDK base64 块，文字在最后", () => {
  const images = ["image/png", "image/jpeg", "image/webp"].map(type => {
    const result = toImageAttachment(sample(type), LIMITS);
    assert.ok(result.ok, type);
    return result.attachment;
  });
  assert.deepEqual(blocksOf("对比这些图", images), [
    ...images.map(({ mediaType, data }) => ({
      type: "image", source: { type: "base64", media_type: mediaType, data },
    })),
    { type: "text", text: "对比这些图" },
  ]);
});

// --- iLink CDN:key 解析与下载解密 ---

test("CDN aes_key 两种野外编码都认", () => {
  const raw = randomBytes(16);
  // 图片:base64(16 字节原文)
  assert.deepEqual(parseCdnAesKey(raw.toString("base64")), raw);
  // 文件/语音/视频:base64(32 位 hex 字符串)
  const hexForm = Buffer.from(raw.toString("hex"), "ascii").toString("base64");
  assert.deepEqual(parseCdnAesKey(hexForm), raw);
});

test("长度不对的 aes_key 直接抛错,不拿去解密", () => {
  // 让它走到 createDecipheriv 才炸的话,错误信息完全看不出是 key 的问题。
  assert.throws(() => parseCdnAesKey(randomBytes(20).toString("base64")), /aes_key/);
});

test("下载地址在没有 full_url 时才自己拼,参数经过转义", () => {
  const url = buildCdnDownloadUrl("a b&c=d", "https://cdn.example/c2c");
  assert.equal(url, "https://cdn.example/c2c/download?encrypted_query_param=a%20b%26c%3Dd");
});

test("加密媒体下载后能还原出明文(与真实 AES-128-ECB 往返)", async (t) => {
  const key = randomBytes(16);
  const plaintext = sample("image/png", 100);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  t.mock.method(globalThis, "fetch", async () =>
    new Response(encrypted, { status: 200 }),
  );

  const got = await fetchCdnMedia(
    { full_url: "https://cdn.example/x", aes_key: key.toString("base64") },
    {},
  );
  assert.deepEqual(got, plaintext);
  // 解出来的东西必须还能被识别成图片,否则解密"成功"也没意义。
  assert.equal(sniffImageMediaType(got), "image/png");
});

test("没有 aes_key 时按未加密处理,而不是报错丢图", async (t) => {
  const plaintext = sample("image/jpeg", 64);
  t.mock.method(globalThis, "fetch", async () => new Response(plaintext, { status: 200 }));
  const got = await fetchCdnMedia({ full_url: "https://cdn.example/x" }, {});
  assert.deepEqual(got, plaintext);
});

test("full_url 优先于自己拼的地址", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    urls.push(String(input));
    return new Response(sample("image/png"), { status: 200 });
  });
  await fetchCdnMedia({ full_url: "https://direct.example/img", encrypt_query_param: "q" }, {});
  assert.equal(urls[0], "https://direct.example/img");
});

test("既无 full_url 也无 encrypt_query_param 时明确报错", async () => {
  await assert.rejects(() => fetchCdnMedia({}, {}), /无法下载/);
});

test("CDN 返回非 2xx 时抛错,不把错误页当图片字节", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("nope", { status: 403 }));
  await assert.rejects(
    () => fetchCdnMedia({ full_url: "https://cdn.example/x" }, {}),
    /403/,
  );
});
