import sharp from "sharp";

// LinkedIn publishing client.
//
// When LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN are set, this posts a real
// share via the LinkedIn UGC Posts API, including an image when one is provided.
// Otherwise it runs in simulation mode so the whole publish/schedule/retry flow
// works end-to-end offline.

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
  data: string; // raw SVG or data URI
  altText?: string;
}

export interface PublishPayload {
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  image?: PublishImagePayload | null;
}

function urnToUrl(urn: string): string {
  // urn:li:share:123 or urn:li:ugcPost:123 -> feed permalink
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;
}

async function imageToUpload(input: PublishImagePayload): Promise<{
  buffer: Uint8Array;
  contentType: "image/png" | "image/jpeg" | "image/gif";
}> {
  const data = input.data.trim();
  const dataUri = data.match(/^data:([^;,]+);base64,(.+)$/);

  if (dataUri) {
    const mime = dataUri[1].toLowerCase();
    const raw = Buffer.from(dataUri[2], "base64");
    if (mime === "image/png" || mime === "image/jpeg" || mime === "image/gif") {
      return { buffer: raw, contentType: mime };
    }
    if (mime === "image/svg+xml") {
      return { buffer: await sharp(raw).png().toBuffer(), contentType: "image/png" };
    }
  }

  if (data.startsWith("<svg")) {
    return {
      buffer: await sharp(Buffer.from(data, "utf8")).png().toBuffer(),
      contentType: "image/png",
    };
  }

  throw new Error("Unsupported image format for LinkedIn upload");
}

async function registerImageUpload(token: string, authorUrn: string): Promise<{
  asset: string;
  uploadUrl: string;
}> {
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

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`LinkedIn image register ${res.status}: ${text.slice(0, 300)}`);
  }

  const data = text ? JSON.parse(text) : {};
  const value = data?.value;
  const uploadUrl =
    value?.uploadMechanism?.[
      "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
    ]?.uploadUrl;
  const asset = value?.asset;

  if (!asset || !uploadUrl) {
    throw new Error("LinkedIn image register response was missing upload details");
  }

  return { asset, uploadUrl };
}

async function uploadImage(token: string, image: PublishImagePayload): Promise<string> {
  const status = linkedInStatus();
  if (!status.authorUrn) throw new Error("LINKEDIN_AUTHOR_URN is required");

  const { asset, uploadUrl } = await registerImageUpload(token, status.authorUrn);
  const upload = await imageToUpload(image);
  const res = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": upload.contentType,
    },
    body: upload.buffer,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LinkedIn image upload ${res.status}: ${text.slice(0, 300)}`);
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
    const token = process.env.LINKEDIN_ACCESS_TOKEN || "";
    const imageAsset = payload.image ? await uploadImage(token, payload.image) : null;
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
                      text: payload.image?.altText || "World of Interns post image",
                    },
                    media: imageAsset,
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
        Authorization: `Bearer ${token}`,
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
