import Anthropic from "@anthropic-ai/sdk";

export interface QualitySettings {
  enabled: boolean;
  apiKey: string;
  model: string;
  /** Pages whose Tesseract confidence is below this get the second pass. */
  threshold: number;
}

export const DEFAULT_QUALITY: QualitySettings = {
  enabled: false,
  apiKey: "",
  model: "claude-opus-5-5",
  threshold: 80,
};

const PROMPT =
  "This is a screenshot of one ebook page. Transcribe the book text on it exactly, " +
  "keeping paragraph breaks as blank lines. Leave out reader interface elements " +
  "(menus, progress bars, page or location numbers). Output only the transcribed text.";

const SUPPORTED = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Cloud second pass for a hard-to-read page ("Quality mode").
 * Sends the page image to Claude with the user's own API key, directly from
 * the browser. Returns null when Claude declines, so the caller keeps the
 * Tesseract text.
 */
export async function transcribeWithClaude(image: Blob, settings: QualitySettings): Promise<string | null> {
  const mediaType = SUPPORTED.has(image.type) ? image.type : "image/png";
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
  const response = await client.beta.messages.create({
    model: settings.model,
    max_tokens: 16000,
    output_config: { effort: "low" },
    // Re-route to another model automatically if this one declines.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mediaType as "image/png", data: await toBase64(image) },
          },
          { type: "text", text: PROMPT },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") return null;
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  return text || null;
}
