import { NextRequest, NextResponse } from "next/server";
import { writeFile, mkdir } from "fs/promises";
import path from "node:path";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant, errorResponse } from "@/lib/tenancy/route";
import {
    UPLOAD_ROOT,
    assertUploadSize,
    buildUploadTarget,
    UploadValidationError,
} from "@/lib/uploads";

/**
 * Phase 3F Slice 3 — upload authorization.
 *
 * PREVIOUSLY: an unauthenticated POST that wrote an attacker-named file into
 * `public/uploads/`, which Next serves statically. Any visitor could write
 * files, and could choose the extension — including `.html`, which the static
 * server would then return as active content.
 *
 * NOW: requires an authenticated, active-tenant session. The storage key is
 * namespaced by the SERVER-derived tenant id, and the extension is matched
 * against an allow-list. The client cannot choose either.
 */
export const POST = withErrorHandling(async (req: NextRequest) => {
    const ctx = await requireActiveTenant();

    const formData = await req.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
        return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
    }

    assertUploadSize(file.size);

    // Throws UploadValidationError for an unsupported extension.
    const target = buildUploadTarget(ctx.organizationId, file.name);

    const buffer = Buffer.from(await file.arrayBuffer());
    assertUploadSize(buffer.byteLength);

    await mkdir(path.dirname(target.filePath), { recursive: true });
    await writeFile(target.filePath, buffer);

    return NextResponse.json(
        {
            url: `/api/uploads/${target.key}`,
            key: target.key,
            contentType: target.contentType,
            size: buffer.byteLength,
        },
        { status: 201 },
    );
}, { allowedTenantRoles: ["OWNER", "ADMIN", "STAFF"] });

export { errorResponse, UPLOAD_ROOT, UploadValidationError };