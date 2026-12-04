import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("open-sse/services/grokTlsClient.js", async (importOriginal) => ({
  ...(await importOriginal()),
  grokTlsFetch: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

const { grokTlsFetch } = await import("open-sse/services/grokTlsClient.js");
const { GrokWebExecutor } = await import("open-sse/executors/grok-web.js");

const CHAT_URL = "https://grok.com/rest/app-chat/conversations/new";
const UPLOAD_URL = "https://grok.com/http/upload-file-v2/direct";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const MP4 = Buffer.from("fake-mp4-bytes");
const FILE_ID = "a0a1a02e-6236-41be-b213-eaa2ac7bd7f2";
const VIDEO_STREAM = [
  JSON.stringify({ result: { conversation: { conversationId: "c1" } } }),
  JSON.stringify({ result: { response: { streamingVideoGenerationResponse: { progress: 100, videoUrl: "users/u1/generated/v1/generated_video.mp4" } } } }),
].join("\n");
const credentials = { apiKey: "sso=test-sso-cookie; cf_clearance=test-clearance" };

let calls;
let chatResponses;
let uploadResponse;

function route(url, init) {
  calls.push({ url, init });
  if (url === UPLOAD_URL) return uploadResponse();
  if (url === CHAT_URL) return (chatResponses.shift() || (() => new Response(VIDEO_STREAM)))();
  if (url.endsWith(".mp4")) return new Response(MP4);
  throw new Error(`unexpected grok call: ${url}`);
}

const chatCalls = () => calls.filter((c) => c.url === CHAT_URL);
const uploadCalls = () => calls.filter((c) => c.url === UPLOAD_URL);
const chatBody = (i = 0) => JSON.parse(chatCalls()[i].init.body);

async function uploadedForm(call) {
  return new Response(call.init.body, { headers: { "content-type": call.init.headers["Content-Type"] } }).formData();
}

function generate(extra = {}) {
  return new GrokWebExecutor().generateMedia({
    prompt: "the windmill turns", kind: "video", size: "16:9", duration: 6, credentials, ...extra,
  });
}

beforeEach(() => {
  calls = [];
  chatResponses = [];
  uploadResponse = () => new Response(JSON.stringify({ uploadId: "u1", fileMetadata: { fileMetadataId: FILE_ID, fileMimeType: "image/png" } }));
  grokTlsFetch.mockReset();
  grokTlsFetch.mockImplementation(async (url, init) => route(url, init));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("grok-web video: text only", () => {
  it("sends the same textToVideo payload as before and uploads nothing", async () => {
    const [media] = await generate();

    expect(media).toEqual({ b64: MP4.toString("base64"), mime: "video/mp4" });
    expect(uploadCalls()).toHaveLength(0);
    expect(chatBody()).toEqual({
      modelName: "imagine-video-gen",
      message: "the windmill turns --mode=custom",
      enableImageStreaming: true,
      enableSideBySide: true,
      sendFinalMetadata: true,
      responseMetadata: { experiments: [], modelConfigOverride: { modelMap: {} } },
      mediaGenInput: {
        textToVideo: { prompt: "the windmill turns", aspectRatio: "16:9", duration: 6, resolutionName: "480p" },
      },
      kind: "CONVERSATION_KIND_IMAGINE",
    });
  });

  it("treats an empty images list as text only", async () => {
    await generate({ images: [] });
    expect(uploadCalls()).toHaveLength(0);
    expect(chatBody().mediaGenInput.textToVideo).toBeDefined();
  });
});

describe("grok-web video: reference image", () => {
  async function expectImageToVideo(expectedBytes) {
    expect(uploadCalls()).toHaveLength(1);
    const form = await uploadedForm(uploadCalls()[0]);
    const file = form.get("file");
    expect(file.type).toBe("image/png");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(expectedBytes);
    expect(form.get("file_source")).toBe("IMAGINE_SELF_UPLOAD_FILE_SOURCE");
    expect(uploadCalls()[0].init.headers.Cookie).toContain("sso=test-sso-cookie");

    const body = chatBody();
    expect(body.message).toBe("the windmill turns --mode=custom");
    expect(body.mediaGenInput).toEqual({
      imageToVideo: {
        prompt: "the windmill turns",
        inputAssets: [FILE_ID],
        aspectRatio: "16:9",
        duration: 6,
        resolutionName: "480p",
        mode: "custom",
      },
    });
  }

  it("uploads a data URL image and sends imageToVideo with the uploaded asset", async () => {
    const [media] = await generate({ images: [`data:image/png;base64,${PNG.toString("base64")}`] });
    expect(media.mime).toBe("video/mp4");
    await expectImageToVideo(PNG);
  });

  it("uploads raw base64 image data", async () => {
    await generate({ images: [PNG.toString("base64")] });
    await expectImageToVideo(PNG);
  });

  it("downloads an http image URL and uploads its bytes", async () => {
    const fetchMock = vi.fn(async () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetchMock);

    await generate({ images: ["https://example.com/character-sheet.png"] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://example.com/character-sheet.png");
    await expectImageToVideo(PNG);
  });

  it("rejects more than one image with a 400 before calling grok", async () => {
    const other = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const err = await generate({ images: [PNG.toString("base64"), other.toString("base64")] }).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/one reference image/);
    expect(calls).toHaveLength(0);
  });

  it("sends the upload without the chat request id header", async () => {
    await generate({ images: [PNG.toString("base64")] });
    expect(uploadCalls()[0].init.headers).not.toHaveProperty("x-xai-request-id");
    expect(chatCalls()[0].init.headers["x-xai-request-id"]).toBeTruthy();
  });

  it("rejects an inline image over 10 MB with a 400 before calling grok", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024 + 1024)]).toString("base64");
    for (const ref of [big, `data:image/png;base64,${big}`]) {
      const err = await generate({ images: [ref] }).catch((e) => e);
      expect(err.status).toBe(400);
      expect(err.message).toMatch(/reference image could not be read/);
    }
    expect(calls).toHaveLength(0);
  });

  it("fails with a clear error and starts no video when the upload fails", async () => {
    uploadResponse = () => new Response(JSON.stringify({ error: { message: "upload rejected" } }), { status: 500 });

    await expect(generate({ images: [PNG.toString("base64")] })).rejects.toThrow(/image upload failed: HTTP 500/);
    expect(chatCalls()).toHaveLength(0);
  });

  it("returns the upload error to the API caller through the video core", async () => {
    uploadResponse = () => new Response("upload backend down", { status: 500 });
    const { handleVideoProxyCore } = await import("open-sse/handlers/videoCore.js");

    const result = await handleVideoProxyCore({
      provider: "grok-web",
      action: "generations",
      rawBody: JSON.stringify({ model: "gw/grok-video", prompt: "the windmill turns", image: PNG.toString("base64") }),
      credentials,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toMatch(/image upload failed: HTTP 500/);
    expect(chatCalls()).toHaveLength(0);
  });

  it("fails when the upload answers without a file id", async () => {
    uploadResponse = () => new Response(JSON.stringify({ uploadId: "u1", terminalError: "unsupported" }));

    await expect(generate({ images: [PNG.toString("base64")] })).rejects.toThrow(/image upload failed/);
    expect(chatCalls()).toHaveLength(0);
  });

  it("rejects input that is not an image with a 400 before calling grok", async () => {
    const err = await generate({ images: ["not an image"] }).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/reference image/);
    expect(calls).toHaveLength(0);
  });
});

describe("grok-web video: image fields through the video core", () => {
  async function core(fields) {
    const { handleVideoProxyCore } = await import("open-sse/handlers/videoCore.js");
    return handleVideoProxyCore({
      provider: "grok-web",
      action: "generations",
      rawBody: JSON.stringify({ model: "gw/grok-video", prompt: "the windmill turns", ...fields }),
      credentials,
    });
  }
  const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`;

  it.each([
    ["image", { image: { url: dataUrl } }],
    ["image_url", { image_url: { url: dataUrl } }],
    ["images", { images: [{ url: dataUrl }] }],
  ])("accepts %s in object form", async (_name, fields) => {
    const result = await core(fields);

    expect(result.success).toBe(true);
    expect(uploadCalls()).toHaveLength(1);
    expect(chatBody().mediaGenInput.imageToVideo.inputAssets).toEqual([FILE_ID]);
  });

  it.each([
    ["an object without url", { image: { path: "/tmp/a.png" } }],
    ["a number", { image_url: 42 }],
    ["a list of unusable entries", { images: [{}, null] }],
  ])("answers 400 for %s instead of a text-only video", async (_name, fields) => {
    const result = await core(fields);

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("grok-web video: resolution", () => {
  it("sends 720p when asked", async () => {
    await generate({ resolution: "720p" });
    expect(chatBody().mediaGenInput.textToVideo.resolutionName).toBe("720p");
  });

  it("sends 720p for image-to-video when asked", async () => {
    await generate({ resolution: "720p", images: [PNG.toString("base64")] });
    expect(chatBody().mediaGenInput.imageToVideo.resolutionName).toBe("720p");
  });

  it("keeps 480p for any other resolution value", async () => {
    await generate({ resolution: "4k" });
    expect(chatBody().mediaGenInput.textToVideo.resolutionName).toBe("480p");
  });

  it("falls back to 480p once when grok rejects 720p", async () => {
    chatResponses = [() => new Response(JSON.stringify({ error: { code: 7, message: "resolution not allowed" } }), { status: 403 })];

    const [media] = await generate({ resolution: "720p", images: [PNG.toString("base64")] });

    expect(media.mime).toBe("video/mp4");
    expect(chatCalls()).toHaveLength(2);
    expect(chatBody(0).mediaGenInput.imageToVideo.resolutionName).toBe("720p");
    expect(chatBody(1).mediaGenInput.imageToVideo).toEqual({ ...chatBody(0).mediaGenInput.imageToVideo, resolutionName: "480p" });
    expect(uploadCalls()).toHaveLength(1);
    expect(chatCalls()[1].init.headers["x-xai-request-id"]).not.toBe(chatCalls()[0].init.headers["x-xai-request-id"]);
  });

  it.each([429, 500, 503])("does not retry 720p at 480p after HTTP %i", async (status) => {
    chatResponses = [() => new Response("upstream says no", { status })];

    await expect(generate({ resolution: "720p" })).rejects.toThrow(new RegExp(`HTTP ${status}`));
    expect(chatCalls()).toHaveLength(1);
  });

  it("does not retry a rejected 480p request", async () => {
    chatResponses = [() => new Response("bad request", { status: 400 })];

    await expect(generate()).rejects.toThrow(/HTTP 400/);
    expect(chatCalls()).toHaveLength(1);
  });

  it("does not retry a Cloudflare challenge at 480p", async () => {
    chatResponses = [() => new Response("<html>Just a moment...</html>", { status: 403 })];

    await expect(generate({ resolution: "720p" })).rejects.toThrow(/Cloudflare/);
    expect(chatCalls()).toHaveLength(1);
  });
});
