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
  image?: Pick<GeneratedImage, "svg" | "altText"> | null;
}

function urnToUrl(urn: string): string {
  // urn:li:share:123 or urn:li:ugcPost:123 -> feed permalink
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;
}

interface UploadableImage {
  data: Buffer;
  contentType: "image/png" | "image/jpeg";
  altText: string;
}

interface RegisteredLinkedInImage {
  asset: string;
  uploadUrl: string;
}

function parseDataUri(value: string): { mimeType: string; data: Buffer } | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(value);
  if (!match) return null;
  const [, mimeType, base64Flag, payload] = match;
  return {
    mimeType,
    data: base64Flag
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload), "utf8"),
  };
}

async function toUploadableImage(
  image: PublishPayload["image"]
): Promise<UploadableImage | null> {
  if (!image?.svg) return null;

  const raw = image.svg.trim();
  const dataUri = parseDataUri(raw);

  if (dataUri) {
    if (dataUri.mimeType === "image/png") {
      return { data: dataUri.data, contentType: "image/png", altText: image.altText };
    }
    if (dataUri.mimeType === "image/jpeg" || dataUri.mimeType === "image/jpg") {
      return { data: dataUri.data, contentType: "image/jpeg", altText: image.altText };
    }
    if (dataUri.mimeType === "image/svg+xml") {
      return {
        data: await sharp(dataUri.data).png().toBuffer(),
        contentType: "image/png",
        altText: image.altText,
      };
    }
    return null;
  }

  if (raw.startsWith("<svg")) {
    return {
      data: await sharp(Buffer.from(raw, "utf8")).png().toBuffer(),
      contentType: "image/png",
      altText: image.altText,
    };
  }

  return null;
}

async function registerLinkedInImage(
  authorUrn: string,
  token: string
): Promise<RegisteredLinkedInImage> {
  const res = await fetch(`${API_BASE}/assets?action=registerUpload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Restli-Protocol-Version": "2.0.0",
    },
    body: JSON.stringify({
      registerUploadRequest: {
        recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
        owner: authorUrn,
        serviceRelationships: [
          {
            relationshipType: "OWNER",
            identifier: "urn:li:userGeneratedContent",
          },
        ],
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LinkedIn image register ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const value = data?.value;
  const uploadUrl =
    value?.uploadMechanism?.[
      "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
    ]?.uploadUrl;
  const asset = value?.asset;

  if (!uploadUrl || !asset) {
    throw new Error("LinkedIn image register response did not include upload URL and asset");
  }

  return { uploadUrl, asset };
}

async function uploadLinkedInImage(
  registered: RegisteredLinkedInImage,
  image: UploadableImage,
  token: string
): Promise<void> {
  const res = await fetch(registered.uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": image.contentType,
    },
    body: image.data,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LinkedIn image upload ${res.status}: ${errText.slice(0, 300)}`);
  }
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
      imageAttached: Boolean(payload.image?.svg),
    };
  }

  try {
    const token = process.env.LINKEDIN_ACCESS_TOKEN;
    if (!token || !status.authorUrn) {
      return {
        ok: false,
        error: "LinkedIn credentials are incomplete",
        simulated: false,
      };
    }

    const hasRequestedImage = Boolean(payload.image?.svg);
    const uploadableImage = await toUploadableImage(payload.image);
    if (hasRequestedImage && !uploadableImage) {
      return {
        ok: false,
        error: "LinkedIn image format is not supported for upload",
        simulated: false,
      };
    }

    let imageAsset: string | null = null;
    if (uploadableImage) {
      const registered = await registerLinkedInImage(status.authorUrn, token);
      await uploadLinkedInImage(registered, uploadableImage, token);
      imageAsset = registered.asset;
    }

    const body = {
      author: status.authorUrn,
      lifecycleState: "PUBLISHED",
      specificContent: {
        "com.linkedin.ugc.ShareContent": {
          shareCommentary: { text: payload.text },
          shareMediaCategory: imageAsset ? "IMAGE" : "NONE",
          ...(imageAsset
            ? {
                media: [
                  {
                    status: "READY",
                    description: {
                      text: uploadableImage?.altText || "World of Interns post image",
                    },
                    media: imageAsset,
                    title: { text: "World of Interns" },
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
      imageAttached: Boolean(imageAsset),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
      simulated: false,
    };
  }
}
