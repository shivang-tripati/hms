import { NextRequest, NextResponse } from 'next/server';
import { generateExcelBuffer } from '@/lib/export-server';
import { errorResponse, requireActiveTenant } from '@/lib/tenancy/route';

export async function POST(req: NextRequest) {
    try {
        await requireActiveTenant();

        const body = await req.json();
        const { title, columns, filters } = body;
        const rows = body.rows || body.data;

        if (!rows || rows.length === 0) {
            return NextResponse.json({ error: "No data to export" }, { status: 400 });
        }

        const buffer = await generateExcelBuffer({ title, columns, rows, filters });

        const fileName = `${title.toLowerCase().replace(/\s+/g, '-')}-${new Date().getTime()}.xlsx`;

        return new NextResponse(new Uint8Array(buffer), {
            status: 200,
            headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'Content-Disposition': `attachment; filename="${fileName}"`,
            },
        });
    } catch (error: any) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error('[EXPORT_EXCEL_ERROR]', error);
        return NextResponse.json({ error: error.message || "Export failed" }, { status: 500 });
    }
}
