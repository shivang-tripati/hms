import type { TenantScopedDb } from "@/lib/tenancy/repository";
import type {
  ClientSummary,
  ClientListReport,
  ClientRecentActivity,
  HoldingOccupancy,
  HoldingSummary,
  MaintenanceRecordItem,
  UpcomingMaintenance,
  MaintenanceMonthlyCost,
  TaskTypeCount,
  TaskCompletionMetrics,
  TaskCostVariance,
  AnalyticsOverview,
} from "./report-types";

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// CLIENT REPORTS
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

/** `db` MUST be a tenant-scoped client (`tenantDb(ctx)`); it is required, not defaulted. */
export async function getClientListReport(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<ClientListReport> {
  const searchFilter = filters?.search
    ? {
      OR: [
        { name: { contains: filters.search, mode: "insensitive" as const } },
        { contactPerson: { contains: filters.search, mode: "insensitive" as const } },
      ],
    }
    : {};

  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const invoiceFilter = Object.keys(dateFilter).length > 0 ? { invoiceDate: dateFilter } : {};
  const bookingFilter = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

  const clients = await db.client.findMany({
    where: { isActive: true, ...searchFilter },
    include: {
      bookings: {
        where: bookingFilter,
        select: { id: true, status: true, totalAmount: true },
      },
      invoices: {
        where: invoiceFilter,
        select: {
          id: true,
          status: true,
          totalAmount: true,
          paidAmount: true,
          invoiceDate: true,
        },
      },
    },
    orderBy: { name: "asc" },
  });

  const clientSummaries: ClientSummary[] = clients.map((client) => {
    const totalInvoiced = client.invoices.reduce(
      (sum, inv) => sum + Number(inv.totalAmount),
      0
    );
    const totalPaid = client.invoices.reduce(
      (sum, inv) => sum + Number(inv.paidAmount),
      0
    );

    const invoicesByStatus: Record<string, number> = {};
    client.invoices.forEach((inv) => {
      invoicesByStatus[inv.status] = (invoicesByStatus[inv.status] || 0) + 1;
    });

    // Calculate average monthly spend from invoices
    const invoiceDates = client.invoices.map(
      (inv) => new Date(inv.invoiceDate)
    );
    let avgMonthlySpend = 0;
    if (invoiceDates.length > 0) {
      const minDate = new Date(
        Math.min(...invoiceDates.map((d) => d.getTime()))
      );
      const maxDate = new Date(
        Math.max(...invoiceDates.map((d) => d.getTime()))
      );
      const monthsDiff =
        (maxDate.getFullYear() - minDate.getFullYear()) * 12 +
        (maxDate.getMonth() - minDate.getMonth()) +
        1;
      avgMonthlySpend = totalInvoiced / Math.max(monthsDiff, 1);
    }

    console.log("clients ", client);
    console.log("active bookings filter", client.bookings.filter(
      (b) => b.status === "ACTIVE" || b.status === "CONFIRMED"
    ).length);
    return {
      clientId: client.id,
      clientName: client.name,
      contactPerson: client.contactPerson,
      totalBookings: client.bookings.length,
      activeBookings: client.bookings.filter(
        (b) => b.status === "ACTIVE" || b.status === "CONFIRMED"
      ).length,
      completedBookings: client.bookings.filter(
        (b) => b.status === "COMPLETED"
      ).length,
      totalInvoiced,
      totalPaid,
      totalPending: totalInvoiced - totalPaid,
      invoiceCount: client.invoices.length,
      invoicesByStatus,
      avgMonthlySpend,
    };
  });

  const totals = clientSummaries.reduce(
    (acc, c) => ({
      totalInvoiced: acc.totalInvoiced + c.totalInvoiced,
      totalPaid: acc.totalPaid + c.totalPaid,
      totalPending: acc.totalPending + c.totalPending,
      totalBookings: acc.totalBookings + c.totalBookings,
    }),
    { totalInvoiced: 0, totalPaid: 0, totalPending: 0, totalBookings: 0 }
  );

  return { clients: clientSummaries, totals };
}

export async function getClientDetail(
  db: TenantScopedDb,
  clientId: string
): Promise<{ summary: ClientSummary; recentActivity: ClientRecentActivity } | null> {
  const client = await db.client.findUnique({
    where: { id: clientId },
    include: {
      bookings: {
        include: {
          holding: { select: { code: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
      },
      invoices: {
        orderBy: { invoiceDate: "desc" },
      },
    },
  });

  if (!client) return null;

  const totalInvoiced = client.invoices.reduce(
    (sum, inv) => sum + Number(inv.totalAmount),
    0
  );
  const totalPaid = client.invoices.reduce(
    (sum, inv) => sum + Number(inv.paidAmount),
    0
  );

  const invoicesByStatus: Record<string, number> = {};
  client.invoices.forEach((inv) => {
    invoicesByStatus[inv.status] = (invoicesByStatus[inv.status] || 0) + 1;
  });

  const invoiceDates = client.invoices.map((inv) => new Date(inv.invoiceDate));
  let avgMonthlySpend = 0;
  if (invoiceDates.length > 0) {
    const minDate = new Date(
      Math.min(...invoiceDates.map((d) => d.getTime()))
    );
    const maxDate = new Date(
      Math.max(...invoiceDates.map((d) => d.getTime()))
    );
    const monthsDiff =
      (maxDate.getFullYear() - minDate.getFullYear()) * 12 +
      (maxDate.getMonth() - minDate.getMonth()) +
      1;
    avgMonthlySpend = totalInvoiced / Math.max(monthsDiff, 1);
  }

  const summary: ClientSummary = {
    clientId: client.id,
    clientName: client.name,
    contactPerson: client.contactPerson,
    totalBookings: client.bookings.length,
    activeBookings: client.bookings.filter(
      (b) => b.status === "ACTIVE" || b.status === "CONFIRMED"
    ).length,
    completedBookings: client.bookings.filter(
      (b) => b.status === "COMPLETED"
    ).length,
    totalInvoiced,
    totalPaid,
    totalPending: totalInvoiced - totalPaid,
    invoiceCount: client.invoices.length,
    invoicesByStatus,
    avgMonthlySpend,
  };

  const recentActivity: ClientRecentActivity = {
    recentBookings: client.bookings.slice(0, 10).map((b) => ({
      id: b.id,
      bookingNumber: b.bookingNumber,
      holdingCode: b.holding.code,
      holdingName: b.holding.name,
      startDate: String(b.startDate),
      endDate: String(b.endDate),
      status: b.status,
      totalAmount: Number(b.totalAmount),
    })),
    recentInvoices: client.invoices.slice(0, 10).map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: String(inv.invoiceDate),
      totalAmount: Number(inv.totalAmount),
      paidAmount: Number(inv.paidAmount),
      status: inv.status,
    })),
  };

  return { summary, recentActivity };
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// HOLDING REPORTS
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

export async function getHoldingOccupancy(db: TenantScopedDb, filters?: { search?: string }): Promise<HoldingOccupancy> {
  const searchFilter = filters?.search
    ? {
      OR: [
        { code: { contains: filters.search, mode: "insensitive" as const } },
        { name: { contains: filters.search, mode: "insensitive" as const } },
      ],
    }
    : {};

  const [total, available, booked, underMaintenance, inactive] =
    await Promise.all([
      db.holding.count({ where: searchFilter }),
      db.holding.count({ where: { status: "AVAILABLE", ...searchFilter } }),
      db.holding.count({ where: { status: "BOOKED", ...searchFilter } }),
      db.holding.count({ where: { status: "UNDER_MAINTENANCE", ...searchFilter } }),
      db.holding.count({ where: { status: "INACTIVE", ...searchFilter } }),
    ]);

  return {
    totalHoldings: total,
    availableHoldings: available,
    bookedHoldings: booked,
    underMaintenanceHoldings: underMaintenance,
    inactiveHoldings: inactive,
    occupancyRate: total > 0 ? (booked / total) * 100 : 0,
  };
}

export async function getHoldingsSummary(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<HoldingSummary[]> {
  const searchFilter = filters?.search
    ? {
      OR: [
        { code: { contains: filters.search, mode: "insensitive" as const } },
        { name: { contains: filters.search, mode: "insensitive" as const } },
      ],
    }
    : {};

  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const taskFilter = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};
  const maintenanceFilter = Object.keys(dateFilter).length > 0 ? { performedDate: dateFilter } : {};
  const invoiceFilter = Object.keys(dateFilter).length > 0 ? { invoiceDate: dateFilter } : {};

  const holdings = await db.holding.findMany({
    where: searchFilter,
    include: {
      city: { select: { name: true } },
      tasks: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          taskType: true,
          status: true,
          createdAt: true,
          executions: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { createdAt: true, condition: true, remarks: true },
          },
        },
      },
      maintenanceRecords: {
        where: maintenanceFilter,
        orderBy: { performedDate: "desc" },
        take: 1,
        select: {
          performedDate: true,
          maintenanceType: true,
          status: true,
          cost: true,
          performedBy: true,
        },
      },
      inspections: {
        orderBy: { inspectionDate: "desc" },
        take: 1,
        select: { inspectionDate: true, condition: true, remarks: true },
      },
      bookings: {
        include: {
          invoices: {
            where: invoiceFilter,
            select: { totalAmount: true, status: true },
          },
        },
      },
    },
    orderBy: { code: "asc" },
  });

  return holdings.map((h) => {
    const tasksByType: Record<string, number> = {};
    const tasksByStatus: Record<string, number> = {};

    // Process all tasks for breakdown, but respect date filters if present
    h.tasks.forEach((t) => {
      const taskDate = new Date(t.createdAt);
      if (filters?.startDate && taskDate < filters.startDate) return;
      if (filters?.endDate && taskDate > filters.endDate) return;

      tasksByType[t.taskType] = (tasksByType[t.taskType] || 0) + 1;
      tasksByStatus[t.status] = (tasksByStatus[t.status] || 0) + 1;
    });

    const revenue = h.bookings.reduce(
      (sum, b) =>
        sum +
        b.invoices
          .filter((inv) => inv.status !== "CANCELLED")
          .reduce((s, inv) => s + Number(inv.totalAmount), 0),
      0
    );

    const latestMaint = h.maintenanceRecords[0] || null;

    // Determine truly latest condition from Inspections or Task Executions
    const latestInspectionRec = h.inspections[0] || null;
    const latestTaskExec = h.tasks[0]?.executions[0] || null;

    let latestCondition: string | null = null;
    let latestInspection: {
      date: string;
      condition: string;
      remarks: string | null;
    } | null = null;

    if (latestInspectionRec && latestTaskExec) {
      if (new Date(latestInspectionRec.inspectionDate) >= new Date(latestTaskExec.createdAt)) {
        latestCondition = latestInspectionRec.condition;
        latestInspection = {
          date: String(latestInspectionRec.inspectionDate),
          condition: latestInspectionRec.condition,
          remarks: latestInspectionRec.remarks,
        };
      } else {
        latestCondition = latestTaskExec.condition;
        latestInspection = {
          date: String(latestTaskExec.createdAt),
          condition: latestTaskExec.condition,
          remarks: latestTaskExec.remarks,
        };
      }
    } else if (latestInspectionRec) {
      latestCondition = latestInspectionRec.condition;
      latestInspection = {
        date: String(latestInspectionRec.inspectionDate),
        condition: latestInspectionRec.condition,
        remarks: latestInspectionRec.remarks,
      };
    } else if (latestTaskExec) {
      latestCondition = latestTaskExec.condition;
      latestInspection = {
        date: String(latestTaskExec.createdAt),
        condition: latestTaskExec.condition,
        remarks: latestTaskExec.remarks,
      };
    }

    return {
      holdingId: h.id,
      code: h.code,
      name: h.name,
      city: h.city.name,
      status: h.status,
      illumination: h.illumination,
      totalArea: Number(h.totalArea),
      totalTasks: Object.values(tasksByType).reduce((a, b) => a + b, 0),
      tasksByType,
      tasksByStatus,
      latestMaintenance: latestMaint
        ? {
          date: String(latestMaint.performedDate),
          type: latestMaint.maintenanceType,
          status: latestMaint.status,
          cost: Number(latestMaint.cost),
          performedBy: latestMaint.performedBy,
        }
        : null,
      latestCondition,
      latestInspection,
      revenue,
    };
  });
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// MAINTENANCE REPORTS
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

export async function getRecentMaintenanceRecords(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<
  MaintenanceRecordItem[]
> {
  const searchFilter = filters?.search
    ? {
      holding: {
        OR: [
          { code: { contains: filters.search, mode: "insensitive" as const } },
          { name: { contains: filters.search, mode: "insensitive" as const } },
        ],
      },
    }
    : {};

  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const records = await db.maintenanceRecord.findMany({
    where: {
      ...searchFilter,
      ...(Object.keys(dateFilter).length > 0 ? { performedDate: dateFilter } : {}),
    },
    take: 50, // Increased take due to filtering
    orderBy: { performedDate: "desc" },
    include: {
      holding: { select: { code: true, name: true } },
    },
  });

  return records.map((r) => ({
    id: r.id,
    holdingCode: r.holding.code,
    holdingName: r.holding.name,
    maintenanceType: r.maintenanceType,
    description: r.description,
    cost: Number(r.cost),
    performedDate: String(r.performedDate),
    performedBy: r.performedBy,
    status: r.status,
  }));
}

export async function getUpcomingMaintenance(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<
  UpcomingMaintenance[]
> {
  const now = new Date();

  const searchFilter = filters?.search
    ? {
      holding: {
        OR: [
          { code: { contains: filters.search, mode: "insensitive" as const } },
          { name: { contains: filters.search, mode: "insensitive" as const } },
        ],
      },
    }
    : {};

  const dateFilter = {
    gte: filters?.startDate && filters.startDate > now ? filters.startDate : now,
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const tasks = await db.task.findMany({
    where: {
      taskType: "MAINTENANCE",
      status: { in: ["PENDING", "IN_PROGRESS"] },
      scheduledDate: dateFilter,
      ...searchFilter,
    },
    take: 50,
    orderBy: { scheduledDate: "asc" },
    include: {
      holding: { select: { code: true, name: true } },
    },
  });

  return tasks.map((t) => ({
    id: t.id,
    title: t.title,
    holdingCode: t.holding?.code ?? "N/A",
    holdingName: t.holding?.name ?? "N/A",
    scheduledDate: String(t.scheduledDate),
    priority: t.priority,
    status: t.status,
    estimatedCost: Number(t.estimatedCost ?? 0),
  }));
}

export async function getMaintenanceMonthlyCosts(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date }): Promise<
  MaintenanceMonthlyCost[]
> {
  // Get last 12 months of maintenance costs OR within filtered range
  const defaultStartDate = new Date();
  defaultStartDate.setMonth(defaultStartDate.getMonth() - 12);

  const startDate = filters?.startDate || defaultStartDate;
  const endDateFilter = filters?.endDate ? { lte: filters.endDate } : {};

  const records = await db.maintenanceRecord.findMany({
    where: {
      performedDate: { gte: startDate, ...endDateFilter },
      status: { not: "CANCELLED" },
    },
    select: { performedDate: true, cost: true },
    orderBy: { performedDate: "asc" },
  });

  const monthly: Record<string, { totalCost: number; count: number }> = {};

  records.forEach((r) => {
    const date = new Date(r.performedDate);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    if (!monthly[key]) monthly[key] = { totalCost: 0, count: 0 };
    monthly[key].totalCost += Number(r.cost);
    monthly[key].count += 1;
  });

  return Object.entries(monthly).map(([month, data]) => ({
    month,
    totalCost: data.totalCost,
    count: data.count,
  }));
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// TASK REPORTS
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

export async function getTaskTypeCounts(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<TaskTypeCount[]> {
  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const searchFilter = filters?.search
    ? { title: { contains: filters.search, mode: "insensitive" as const } }
    : {};

  const tasks = await db.task.findMany({
    where: {
      ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
      ...searchFilter,
    },
    select: { taskType: true, status: true },
  });

  const map: Record<
    string,
    { count: number; statusBreakdown: Record<string, number> }
  > = {};

  tasks.forEach((t) => {
    if (!map[t.taskType]) map[t.taskType] = { count: 0, statusBreakdown: {} };
    map[t.taskType].count += 1;
    map[t.taskType].statusBreakdown[t.status] =
      (map[t.taskType].statusBreakdown[t.status] || 0) + 1;
  });

  return Object.entries(map).map(([taskType, data]) => ({
    taskType,
    count: data.count,
    statusBreakdown: data.statusBreakdown,
  }));
}

export async function getTaskCompletionMetrics(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<
  TaskCompletionMetrics[]
> {
  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };
  const completedDateFilter = {
    not: null,
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const searchFilter = filters?.search
    ? { title: { contains: filters.search, mode: "insensitive" as const } }
    : {};

  const tasks = await db.task.findMany({
    where: {
      completedDate: completedDateFilter,
      ...searchFilter,
    },
    select: { taskType: true, scheduledDate: true, completedDate: true },
  });

  const map: Record<
    string,
    { totalDays: number; count: number; completed: number }
  > = {};

  tasks.forEach((t) => {
    if (!map[t.taskType])
      map[t.taskType] = { totalDays: 0, count: 0, completed: 0 };

    if (t.completedDate) {
      const scheduled = new Date(t.scheduledDate).getTime();
      const completed = new Date(t.completedDate).getTime();
      const days = Math.max(
        0,
        (completed - scheduled) / (1000 * 60 * 60 * 24)
      );
      map[t.taskType].totalDays += days;
      map[t.taskType].completed += 1;
    }
    map[t.taskType].count += 1;
  });

  // Also get total tasks per type
  const allTasks = await db.task.groupBy({
    by: ["taskType"],
    where: {
      ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
      ...searchFilter,
    },
    _count: true,
  });

  return allTasks.map((t) => ({
    taskType: t.taskType,
    avgCompletionDays:
      map[t.taskType]?.completed > 0
        ? Number(
          (
            map[t.taskType].totalDays / map[t.taskType].completed
          ).toFixed(1)
        )
        : 0,
    totalTasks: t._count,
    completedTasks: map[t.taskType]?.completed ?? 0,
  }));
}

export async function getTaskCostVariance(db: TenantScopedDb, filters?: { startDate?: Date; endDate?: Date; search?: string }): Promise<TaskCostVariance[]> {
  const dateFilter = {
    ...(filters?.startDate ? { gte: filters.startDate } : {}),
    ...(filters?.endDate ? { lte: filters.endDate } : {}),
  };

  const searchFilter = filters?.search
    ? { title: { contains: filters.search, mode: "insensitive" as const } }
    : {};

  const tasks = await db.task.findMany({
    where: {
      estimatedCost: { not: null },
      actualCost: { not: null },
      ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
      ...searchFilter,
    },
    select: { taskType: true, estimatedCost: true, actualCost: true },
  });

  const map: Record<
    string,
    { estimated: number; actual: number; count: number }
  > = {};

  tasks.forEach((t) => {
    if (!map[t.taskType])
      map[t.taskType] = { estimated: 0, actual: 0, count: 0 };
    map[t.taskType].estimated += Number(t.estimatedCost);
    map[t.taskType].actual += Number(t.actualCost);
    map[t.taskType].count += 1;
  });

  return Object.entries(map).map(([taskType, data]) => ({
    taskType,
    totalEstimatedCost: data.estimated,
    totalActualCost: data.actual,
    variancePercent:
      data.estimated > 0
        ? Number(
          (
            ((data.actual - data.estimated) / data.estimated) *
            100
          ).toFixed(1)
        )
        : 0,
    taskCount: data.count,
  }));
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// ANALYTICS OVERVIEW (Dashboard)
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

export async function getAnalyticsOverview(db: TenantScopedDb): Promise<AnalyticsOverview> {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

  const [
    totalRevenueAgg,
    totalPendingAgg,
    activeBookings,
    totalClients,
    totalHoldings,
    bookedHoldings,
    pendingTasks,
    maintenanceCostAgg,
    invoicesForChart,
    bookingsByStatusRaw,
    tasksByTypeRaw,
    topClientsRaw,
  ] = await Promise.all([
    // Total invoiced revenue
    db.invoice.aggregate({
      _sum: { totalAmount: true },
      where: { status: { not: "CANCELLED" } },
    }),
    // Total pending
    db.invoice.aggregate({
      _sum: { totalAmount: true, paidAmount: true },
      where: {
        status: { in: ["SENT", "PARTIALLY_PAID", "OVERDUE"] },
      },
    }),
    // Active bookings
    db.booking.count({
      where: {
        status: { in: ["CONFIRMED", "ACTIVE"] },
      },
    }),
    db.client.count({ where: { isActive: true } }),
    db.holding.count(),
    db.holding.count({ where: { status: "BOOKED" } }),
    db.task.count({
      where: { status: { in: ["PENDING", "IN_PROGRESS"] } },
    }),
    // Maintenance cost this month
    db.maintenanceRecord.aggregate({
      _sum: { cost: true },
      where: {
        performedDate: { gte: startOfMonth, lte: endOfMonth },
        status: { not: "CANCELLED" },
      },
    }),
    // Revenue by month (last 12 months)
    db.invoice.findMany({
      where: {
        invoiceDate: { gte: twelveMonthsAgo },
        status: { not: "CANCELLED" },
      },
      select: { invoiceDate: true, totalAmount: true, paidAmount: true },
    }),
    // Bookings by status
    db.booking.groupBy({ by: ["status"], _count: true }),
    // Tasks by type
    db.task.groupBy({ by: ["taskType"], _count: true }),
    // Top clients by revenue
    db.client.findMany({
      where: { isActive: true },
      include: {
        invoices: {
          where: { status: { not: "CANCELLED" } },
          select: { totalAmount: true },
        },
      },
      orderBy: { name: "asc" },
    }),
  ]);

  // Calculate revenue by month
  const revenueByMonth: Record<
    string,
    { revenue: number; collected: number }
  > = {};
  invoicesForChart.forEach((inv) => {
    const date = new Date(inv.invoiceDate);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    if (!revenueByMonth[key])
      revenueByMonth[key] = { revenue: 0, collected: 0 };
    revenueByMonth[key].revenue += Number(inv.totalAmount);
    revenueByMonth[key].collected += Number(inv.paidAmount);
  });

  // Sort months and format
  const sortedMonths = Object.entries(revenueByMonth)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, data]) => ({
      month,
      revenue: data.revenue,
      collected: data.collected,
    }));

  // Top 5 clients by revenue
  const clientRevenue = topClientsRaw
    .map((c) => ({
      name: c.name,
      revenue: c.invoices.reduce(
        (sum, inv) => sum + Number(inv.totalAmount),
        0
      ),
    }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 5);

  const totalPendingAmount =
    Number(totalPendingAgg._sum.totalAmount ?? 0) -
    Number(totalPendingAgg._sum.paidAmount ?? 0);

  return {
    kpis: {
      totalRevenue: Number(totalRevenueAgg._sum.totalAmount ?? 0),
      totalPending: totalPendingAmount,
      occupancyRate:
        totalHoldings > 0
          ? Number(((bookedHoldings / totalHoldings) * 100).toFixed(1))
          : 0,
      activeBookings,
      totalClients,
      totalHoldings,
      pendingTasks,
      maintenanceCostThisMonth: Number(
        maintenanceCostAgg._sum.cost ?? 0
      ),
    },
    revenueByMonth: sortedMonths,
    bookingsByStatus: bookingsByStatusRaw.map((b) => ({
      status: b.status,
      count: b._count,
    })),
    tasksByType: tasksByTypeRaw.map((t) => ({
      type: t.taskType,
      count: t._count,
    })),
    topClients: clientRevenue,
  };
}
