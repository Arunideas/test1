// LinkedIn publishing client.
//
// When LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN are set, this posts a real
// text share via the LinkedIn UGC Posts API. Otherwise it runs in simulation
// mode so the whole publish/schedule/retry flow works end-to-end offline.

import sharp from "sharp";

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

export interface LinkedInImagePayload {
  data: string;
  altText?: string | null;
}

export interface PublishPayload {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  image?: LinkedInImagePayload | null;
}

function urnToUrl(urn: string): string {
  // urn:li:share:123 or urn:li:ugcPost:123 -> feed permalink
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;
}

interface PreparedImage {
  bytes: Buffer;
  mimeType: "image/png" | "image/jpeg" | "image/gif";
  altText?: string | null;
}

function parseDataUri(data: string): { mimeType: string; bytes: Buffer } | null {
  const match = data.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
  if (!match) return null;
  const [, mimeType, base64, body] = match;
  return {
    mimeType,
    bytes: Buffer.from(body, base64 ? "base64" : "utf8"),
  };
}

function isSupportedUploadType(mimeType: string): mimeType is PreparedImage["mimeType"] {
  return mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/gif";
}

async function toPng(bytes: Buffer): Promise<PreparedImage> {
  return {
    bytes: await sharp(bytes).png().toBuffer(),
    mimeType: "image/png",
  };
}

async function prepareImage(image: LinkedInImagePayload): Promise<PreparedImage> {
  const data = image.data.trim();
  const parsed = parseDataUri(data);

  if (parsed) {
    if (isSupportedUploadType(parsed.mimeType)) {
      return { bytes: parsed.bytes, mimeType: parsed.mimeType, altText: image.altText };
    }
    const converted = await toPng(parsed.bytes);
    return { ...converted, altText: image.altText };
  }

  if (data.startsWith("<svg")) {
    const converted = await toPng(Buffer.from(data, "utf8"));
    return { ...converted, altText: image.altText };
  }

  if (/^https?:\/\//i.test(data)) {
    const res = await fetch(data);
    if (!res.ok) throw new Error(`Image fetch failed: ${res.status}`);
    const contentType = res.headers.get("content-type")?.split(";")[0] ?? "";
    const bytes = Buffer.from(await res.arrayBuffer());
    if (isSupportedUploadType(contentType)) {
      return { bytes, mimeType: contentType, altText: image.altText };
    }
    const converted = await toPng(bytes);
    return { ...converted, altText: image.altText };
  }

  throw new Error("Unsupported image format for LinkedIn upload");
}

async function uploadImageToLinkedIn(
  image: LinkedInImagePayload,
  authorUrn: string
): Promise<string> {
  const prepared = await prepareImage(image);
  const registerRes = await fetch(`${API_BASE}/assets?action=registerUpload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.LINKEDIN_ACCESS_TOKEN}`,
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

  if (!registerRes.ok) {
    const errText = await registerRes.text().catch(() => "");
    throw new Error(`LinkedIn image registration ${registerRes.status}: ${errText.slice(0, 300)}`);
  }

  const registered = await registerRes.json();
  const value = registered?.value;
  const asset = value?.asset as string | undefined;
  const uploadUrl = value?.uploadMechanism?.[
    "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
  ]?.uploadUrl as string | undefined;

  if (!asset || !uploadUrl) {
    throw new Error("LinkedIn image registration did not return an upload URL");
  }

  const uploadRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${process.env.LINKEDIN_ACCESS_TOKEN}`,
      "Content-Type": prepared.mimeType,
    },
    body: new Blob([prepared.bytes], { type: prepared.mimeType }),
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => "");
    throw new Error(`LinkedIn image upload ${uploadRes.status}: ${errText.slice(0, 300)}`);
  }

  return asset;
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
    const mediaUrn = payload.image
      ? await uploadImageToLinkedIn(payload.image, status.authorUrn!)
      : null;
    const body = {
      author: status.authorUrn,
      lifecycleState: "PUBLISHED",
      specificContent: {
        "com.linkedin.ugc.ShareContent": {
          shareCommentary: { text: payload.text },
          shareMediaCategory: mediaUrn ? "IMAGE" : "NONE",
          ...(mediaUrn
            ? {
                media: [
                  {
                    status: "READY",
                    description: payload.image?.altText
                      ? { text: payload.image.altText }
                      : undefined,
                    media: mediaUrn,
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
      imageAttached: Boolean(mediaUrn),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
      simulated: false,
    };
  }
}
