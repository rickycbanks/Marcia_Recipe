import { apiHandler, jsonOk } from "@/lib/api";
import { notFound } from "@/lib/errors";
import { assertUuid } from "@/lib/ids";
import { requireOwner } from "@/lib/authorization/guards";
import { readStagedMediaFile, removeStagedMedia } from "@/lib/media/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Params {
  params: Promise<{ mediaId: string }>;
}

/** Owner-only preview of a staged image (before the recipe is created). */
export const GET = apiHandler(async (_request, { params }: Params) => {
  const owner = await requireOwner();
  const { mediaId } = await params;
  const bytes = await readStagedMediaFile(owner, assertUuid(mediaId));
  if (!bytes) throw notFound("Staged media not found");
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-cache, no-store, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

/** Owner-only discard of a staged image upload. */
export const DELETE = apiHandler(async (_request, { params }: Params) => {
  const owner = await requireOwner();
  const { mediaId } = await params;
  await removeStagedMedia(owner, assertUuid(mediaId));
  return jsonOk({ ok: true });
});
