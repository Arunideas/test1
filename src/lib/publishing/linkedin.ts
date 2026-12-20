// LinkedIn publishing client.
//
// When LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN are set, this posts a real
// share via the LinkedIn UGC Posts API. Otherwise it runs in simulation mode so
// the whole publish/schedule/retry flow works end-to-end offline.

import sharp from "sharp";
import type { GeneratedImage } from "../types";

const API_BASE = process.env.LINKEDIN_API_BASE || "https://api.linkedin.com/v2";

export interface LinkedInStatus {
  connected: boolean;
  authorUrn: string | null;
  simulated: boolean;
}

export function linkedInStatus(): LinkedInStatus {
  const connected = Boolean(
    process.env.LINKEDIN_ACCESS_TOKEN && process.env.LINKEDIN_AUTHOR_URN
  );
  return {
    connected,
    authorUrn: process.env.LINKEDIN_AUTHOR_URN || null,
    simulated: !connected,
  };
}

export interface PublishResult {
  ok: boolean;
  postUrl?: string;
  postUrn?: string;
  error?: string;
  simulated: boolean;
  imageAttached?: boolean;
}

export interface PublishPayload {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  image?: GeneratedImage | null;
  imageTitle?: string;
}

function urnToUrl(urn: string): string {
  // urn:li:share:123 or urn:li:ugcPost:123 -> feed permalink
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;
}

function isDataUri(value: string): boolean {
  return /^data:image\//i.test(value);
}

function decodeDataUri(value: string): Buffer | null {
  const match = value.match(/^data:([^;,]+)(;base64)?,(.*)$/i);
  if (!match) return null;
  const [, , base64, body] = match;
  return Buffer.from(decodeURIComponent(body), base64 ? "base64" : "utf8");
}

async function toPngBuffer(image: GeneratedImage): Promise<Buffer> {
  const raw = image.svg.trim();
  let input: Buffer;

  if (isDataUri(raw)) {
    const decoded = decodeDataUri(raw);
    if (!decoded) throw new Error("Unsupported image data URI");
    input = decoded;
  } else if (/^https?:\/\//i.test(raw)) {
    throw new Error("Remote image URLs are not supported for LinkedIn upload");
  } else if (/^\s*<svg[\s>]/i.test(raw)) {
    input = Buffer.from(raw, "utf8");
  } else {
    throw new Error("Unsupported image format");
  }

  return sharp(input).flatten({ background: "#ffffff" }).png().toBuffer();
}

async function registerImageUpload(authorUrn: string): Promise<{
  uploadUrl: string;
  asset: string;
}> {
  const res = await fetch(`${API_BASE}/assets?action=registerUpload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.LINKEDIN_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Restli-Protocol-Version": "2.0.0",
    },
    body: JSON.stringify({
      registerUploadRequest: {
        owner: authorUrn,
        recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
        serviceRelationships: [
          {
            relationshipType: "OWNER",
            identifier: "urn:li:userGeneratedContent",
          },
        ],
        supportedUploadMechanism: ["SYNCHRONOUS_UPLOAD"],
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LinkedIn image registration ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json().catch(() => ({}));
  const value = data?.value;
  const uploadUrl =
    value?.uploadMechanism?.[
      "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
    ]?.uploadUrl;
  const asset = value?.asset;

  if (!uploadUrl || !asset) {
    throw new Error("LinkedIn image registration response was missing upload data");
  }

  return { uploadUrl, asset };
}

async function uploadImage(
  image: GeneratedImage,
  authorUrn: string
): Promise<{ asset: string; bytes: number }> {
  const png = await toPngBuffer(image);
  const registered = await registerImageUpload(authorUrn);
  const res = await fetch(registered.uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${process.env.LINKEDIN_ACCESS_TOKEN}`,
      "Content-Type": "image/png",
    },
    body: png,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LinkedIn image upload ${res.status}: ${errText.slice(0, 300)}`);
  }

  return { asset: registered.asset, bytes: png.byteLength };
}

export async function publishToLinkedIn(
  payload: PublishPayload
): Promise<PublishResult> {
  const status = linkedInStatus();

  if (status.simulated) {
    // Deterministic-ish simulated urn so the UI has a link to show.
    const fake = `urn:li:share:sim${Date.now()}`;
    return {
      ok: true,
      postUrn: fake,
      postUrl: urnToUrl(fake),
      simulated: true,
      imageAttached: Boolean(payload.image),
    };
  }

  try {
    if (!status.authorUrn) {
      return {
        ok: false,
        error: "LINKEDIN_AUTHOR_URN is required for live publishing",
        simulated: false,
        imageAttached: false,
      };
    }

    const uploaded = payload.image
      ? await uploadImage(payload.image, status.authorUrn)
      : null;
    const body = {
      author: status.authorUrn,
      lifecycleState: "PUBLISHED",
      specificContent: {
        "com.linkedin.ugc.ShareContent": {
          shareCommentary: { text: payload.text },
          shareMediaCategory: uploaded ? "IMAGE" : "NONE",
          ...(uploaded
            ? {
                media: [
                  {
                    status: "READY",
                    description: {
                      text: payload.image?.altText || payload.imageTitle || "LinkedIn post image",
                    },
                    media: uploaded.asset,
                    title: {
                      text: payload.imageTitle || "World of Interns",
                    },
                  },
                ],
              }
            : {}),
        },
      },
      visibility: {
        "com.linkedin.ugc.MemberNetworkVisibility": payload.visibility,
      },
    };

    const res = await fetch(`${API_BASE}/ugcPosts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.LINKEDIN_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Restli-Protocol-Version": "2.0.0",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        error: `LinkedIn API ${res.status}: ${errText.slice(0, 300)}`,
        simulated: false,
      };
    }

    const data = await res.json().catch(() => ({}));
    const urn: string = data?.id || res.headers.get("x-restli-id") || "";
    return {
      ok: true,
      postUrn: urn,
      postUrl: urn ? urnToUrl(urn) : undefined,
      simulated: false,
      imageAttached: Boolean(uploaded),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
      simulated: false,
      imageAttached: false,
    };
  }
}
