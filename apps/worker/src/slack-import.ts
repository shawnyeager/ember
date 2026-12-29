import type { RoomId, UserId } from "@ember/protocol";
import { jsonBodyOf } from "./bodies";
import type { Env } from "./env";
import { attachedFile, objectKey, type AttachedFile } from "./files/blobs";
import { previewFromImages } from "./files/previews";
import { identifiedOf, keptAs } from "./files/uploads";
import { bearerTokenOf, isSecretToken, isToken, secretOf } from "./secrets";
import { workspace } from "./workspace";

export const SLACK_IMPORT_PREFIX = "/api/internal/slack-import/";

const problem = (status: number, message: string) => Response.json({ error: message }, { status });

async function authorized(request: Request, env: Env): Promise<boolean> {
  const token = secretOf(env.EMBER_IMPORT_TOKEN);
  if (token === undefined || !isSecretToken(token)) return false;
  return isToken(bearerTokenOf(request), token);
}

export async function slackImport(request: Request, env: Env, pathname: string): Promise<Response> {
  if (request.method !== "POST" || !(await authorized(request, env))) return problem(404, "Not found");
  const action = pathname.slice(SLACK_IMPORT_PREFIX.length);
  const body = (await jsonBodyOf(request)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return problem(400, "Invalid JSON body");

  if (action === "setup") {
    const result = await workspace(env).importSetup(body as Parameters<ReturnType<typeof workspace>["importSetup"]>[0]);
    return Response.json(result);
  }

  if (action === "file") {
    if (!env.FILES) return problem(503, "FILES R2 bucket not bound");
    const roomId = String(body.roomId || "") as RoomId;
    const blobId = String(body.blobId || "");
    const uploaderId = String(body.uploaderId || "") as UserId;
    const filename = String(body.filename || "file");
    const contentType = String(body.contentType || "application/octet-stream");
    const createdAt = String(body.createdAt || new Date().toISOString());
    const sourceUrl = String(body.sourceUrl || "");
    const parentId = typeof body.parentId === "string" ? body.parentId : null;
    const alsoSent = Boolean(body.alsoSent);

    if (!roomId || !/^[0-9a-z]{28}$/.test(blobId) || !uploaderId || !sourceUrl) {
      return problem(400, "Missing required file fields");
    }

    const upstream = await fetch(sourceUrl);
    if (!upstream.ok) return problem(502, `Upstream file fetch failed (${upstream.status})`);
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const identified = identifiedOf(bytes, filename, contentType);
    const key = objectKey(blobId);

    const existing = await env.FILES.head(key);
    if (!existing) {
      await env.FILES.put(key, bytes, keptAs(identified.contentType, filename));
    }

    const preview = await previewFromImages(env, env.FILES, blobId, {
      filename,
      byteSize: bytes.byteLength,
      contentType: identified.contentType,
      metadata: identified.metadata,
    });

    const blobRecord = {
      id: blobId,
      uploaderId,
      filename,
      contentType: identified.contentType,
      byteSize: bytes.byteLength,
      metadata: identified.metadata,
      multipartUploadId: null,
      parts: [],
      clientMessageId: null,
      completedAt: createdAt,
      messageId: null,
      preview,
      parentId,
      alsoSent,
      waveform: null,
      duration: null,
    };

    await env.CHAT_ROOM.getByName(roomId).importBlob(roomId, {
      id: blobId,
      uploaderId,
      filename,
      contentType: identified.contentType,
      byteSize: bytes.byteLength,
      metadata: identified.metadata,
      preview,
      createdAt,
      parentId,
      alsoSent,
    });

    const file: AttachedFile = attachedFile(blobRecord, identified);
    return Response.json({ file });
  }

  if (action === "messages") {
    const roomId = String(body.roomId || "") as RoomId;
    const items = Array.isArray(body.messages) ? body.messages : null;
    const lastMessageAt = typeof body.lastMessageAt === "string" ? body.lastMessageAt : null;
    if (!roomId || !items) return problem(400, "Missing roomId or messages");

    const result = await env.CHAT_ROOM.getByName(roomId).importMessages(
      roomId,
      items as Parameters<ReturnType<Env["CHAT_ROOM"]["getByName"]>["importMessages"]>[1],
    );
    if (lastMessageAt) {
      await workspace(env).importTouchRoom(roomId, lastMessageAt);
    }
    return Response.json(result);
  }

  if (action === "reindex") {
    const roomId = String(body.roomId || "") as RoomId;
    if (!roomId) return problem(400, "Missing roomId");
    const room = env.CHAT_ROOM.getByName(roomId);
    await room.reindex(roomId);
    return Response.json({ ok: true, roomId });
  }

  return problem(404, "Not found");
}
