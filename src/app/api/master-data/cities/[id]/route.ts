import { errorResponse, requireActiveTenant, sharedMasterDataWriteForbidden } from "@/lib/tenancy/route";

export async function PUT() {
    try {
        await requireActiveTenant();
        return sharedMasterDataWriteForbidden();
    } catch (error) {
        return errorResponse(error);
    }
}

export async function DELETE() {
    try {
        await requireActiveTenant();
        return sharedMasterDataWriteForbidden();
    } catch (error) {
        return errorResponse(error);
    }
}
