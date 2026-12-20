// LinkedIn publishing client.
//
// When LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN are set, this posts a real
// share via the LinkedIn UGC Posts API. If an image is supplied, the image is
// converted to LinkedIn-ready media and attached to the post. Otherwise it runs
// in simulation mode so the whole publish/schedule/retry flow works end-to-end
// offline.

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

export interface PublishImagePayload {
  data: string;
  altText?: string | null;
}

export interface PublishPayload {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  image?: PublishImagePayload | null;
}

interface PreparedImage {
  buffer: Buffer;
  contentType: "image/jpeg";
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function urnToUrl(urn: string): string {
  // urn:li:share:123 or urn:li:ugcPost:123 -> feed permalink
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;
}

function parseDataUri(input: string): { mediaType: string; buffer: Buffer } | null {
  const match = input.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!match) return null;
  const mediaType = match[1] || "application/octet-stream";
  const isBase64 = Boolean(match[2]);
  const data = match[3] || "";
  return {
    mediaType,
    buffer: isBase64
      ? Buffer.from(data, "base64")
      : Buffer.from(decodeURIComponent(data), "utf8"),
  };
}

async function readImageBytes(input: string): Promise<{ buffer: Buffer; mediaType: string }> {
  const trimmed = input.trim();
  if (trimmed.startsWith("<svg")) {
    return { buffer: Buffer.from(trimmed, "utf8"), mediaType: "image/svg+xml" };
  }

  const dataUri = parseDataUri(trimmed);
  if (dataUri) return dataUri;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Unsupported image payload: expected SVG markup, data URI, or image URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Unsupported image URL protocol");
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Image fetch failed ${res.status}`);
  const contentLength = Number(res.headers.get("content-length") || "0");
  if (contentLength > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large for LinkedIn upload");
  }
  const arr = await res.arrayBuffer();
  if (arr.byteLength > MAX_IMAGE_BYTES) {
    throw new Error("Image is too large for LinkedIn upload");
  }
  return {
    buffer: Buffer.from(arr),
    mediaType: res.headers.get("content-type") || "application/octet-stream",
  };
}

async function prepareImageForLinkedIn(image: PublishImagePayload): Promise<PreparedImage> {
  const source = await readImageBytes(image.data);
  if (!source.mediaType.startsWith("image/")) {
    throw new Error(`Unsupported image content type: ${source.mediaType}`);
  }

  const buffer = await sharp(source.buffer, { limitInputPixels: 24_000_000 })
    .rotate()
    .resize(1200, 1200, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();

  return { buffer, contentType: "image/jpeg" };
}

async function uploadImageToLinkedIn(
  image: PublishImagePayload,
  authorUrn: string
): Promise<string> {
  const token = process.env.LINKEDIN_ACCESS_TOKEN;
  const prepared = await prepareImageForLinkedIn(image);

  const registerRes = await fetch(`${API_BASE}/assets?action=registerUpload`, {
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

  if (!registerRes.ok) {
    const errText = await registerRes.text().catch(() => "");
    throw new Error(`LinkedIn image registration ${registerRes.status}: ${errText.slice(0, 300)}`);
  }

  const uploadData = (await registerRes.json()) as {
    value?: {
      asset?: string;
      uploadMechanism?: {
        "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"?: {
          uploadUrl?: string;
        };
      };
    };
  };
  const asset = uploadData.value?.asset;
  const uploadUrl =
    uploadData.value?.uploadMechanism?.[
      "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
    ]?.uploadUrl;

  if (!asset || !uploadUrl) {
    throw new Error("LinkedIn image registration did not return an upload URL");
  }

  const uploadRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": prepared.contentType,
    },
    body: prepared.buffer,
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
    const imageAsset = payload.image
      ? await uploadImageToLinkedIn(payload.image, status.authorUrn as string)
      : null;
    const shareContent = imageAsset
      ? {
          shareCommentary: { text: payload.text },
          shareMediaCategory: "IMAGE",
          media: [
            {
              status: "READY",
              media: imageAsset,
              title: { text: "World of Interns" },
              description: { text: payload.image?.altText || "World of Interns image" },
            },
          ],
        }
      : {
          shareCommentary: { text: payload.text },
          shareMediaCategory: "NONE",
        };

    const body = {
      author: status.authorUrn,
      lifecycleState: "PUBLISHED",
      specificContent: {
        "com.linkedin.ugc.ShareContent": shareContent,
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
