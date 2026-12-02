import { Router, type IRouter } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { prisma } from "@techbubble/database";
import { CLIENT_STATUSES } from "../lib/client-status";
import type { AuthRequest } from "../middleware/auth";
import { emailTbosUserInvite } from "../lib/user-invite.js";

const router: IRouter = Router();

const contactSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email(),
  position: z.string().max(200).optional().default(""),
  phoneCountryCode: z.string().min(1).max(8),
  phoneNumber: z.string().min(4).max(20),
  order: z.number().int().default(0),
});

const clientSchema = z.object({
  name: z.string().min(1).max(200),
  website: z.string().max(500).optional().default(""),
  country: z.string().min(1).max(200),
  order: z.number().int().optional(),
  status: z.enum(CLIENT_STATUSES).default("ACTIVE"),
  contacts: z.array(contactSchema).optional().default([]),
});

function toNumber(value: { toString(): string } | number | null | undefined): number {
  if (value == null) return 0;
  return typeof value === "number" ? value : Number(value.toString());
}

function isOpenDeal(o: {
  active: boolean;
  status: string;
  stage?: { name?: string | null; stageType?: string | null } | null;
}) {
  if (!o.active) return false;
  if (o.status === "REJECTED" || o.status === "ACCEPTED") return false;
  const type = (o.stage?.stageType || "").toLowerCase();
  if (type === "won" || type === "lost") return false;
  const name = (o.stage?.name || "").toLowerCase();
  if (name === "won" || name === "lost") return false;
  return true;
}

function serializeClient(row: {
  id: string;
  name: string;
  website: string;
  country: string;
  order: number;
  status: string;
  customFields?: unknown;
  createdAt: Date;
  updatedAt: Date;
  contacts?: unknown[];
  _count?: { opportunities: number; contracts?: number };
  opportunities?: Array<{
    id: string;
    name: string;
    amount: { toString(): string } | number;
    currency: string;
    status: string;
    active: boolean;
    updatedAt?: Date;
    owner?: { name: string | null; email: string } | null;
    stage?: { id: string; name: string; stageType?: string | null } | null;
  }>;
  contracts?: Array<{
    id: string;
    contractNumber: string;
    title: string;
    status: string;
    consumed: { toString(): string } | number;
    contractValue: { toString(): string } | number;
    invoices?: Array<{ totalAmount: { toString(): string } | number; status?: string }>;
  }>;
}) {
  const opportunities = (row.opportunities ?? []).map((o) => ({
    id: o.id,
    name: o.name,
    amount: toNumber(o.amount),
    currency: o.currency,
    status: o.status,
    active: o.active,
    stage: o.stage?.name ?? null,
    stageId: o.stage?.id ?? null,
    stageType: o.stage?.stageType ?? null,
    updatedAt: o.updatedAt,
    ownerName: o.owner?.name?.trim() || o.owner?.email || null,
  }));
  const openDeals = opportunities.filter((o) =>
    isOpenDeal({
      active: o.active,
      status: o.status,
      stage: { name: o.stage, stageType: o.stageType },
    }),
  );
  const opportunityAmount = openDeals.reduce((s, o) => s + o.amount, 0);
  const ownerName =
    openDeals.find((o) => o.ownerName)?.ownerName ||
    opportunities.find((o) => o.ownerName)?.ownerName ||
    null;
  const lastContactAt = opportunities.reduce<Date | null>((latest, o) => {
    if (!o.updatedAt) return latest;
    if (!latest || o.updatedAt > latest) return o.updatedAt;
    return latest;
  }, null);
  const balance = (row.contracts ?? []).reduce((sum, c) => {
    const invoices = c.invoices ?? [];
    return (
      sum +
      invoices
        .filter((inv) => !inv.status || inv.status === "AWAITING_PAYMENT")
        .reduce((s, inv) => s + toNumber(inv.totalAmount), 0)
    );
  }, 0);
  const contracts = (row.contracts ?? []).map((c) => ({
    id: c.id,
    contractNumber: c.contractNumber,
    title: c.title,
    status: c.status,
    consumed: toNumber(c.consumed),
    contractValue: toNumber(c.contractValue),
  }));
  return {
    id: row.id,
    name: row.name,
    website: row.website,
    country: row.country,
    order: row.order,
    status: row.status,
    customFields: row.customFields ?? null,
    opportunityCount: openDeals.length,
    opportunityAmount,
    ownerName,
    lastContactAt,
    balance,
    contacts: row.contacts ?? [],
    opportunities,
    contracts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function allocateNextClientOrder(): Promise<number> {
  const result = await prisma.client.aggregate({ _max: { order: true } });
  return (result._max.order ?? 0) + 1;
}

router.post("/contacts/:contactId/create-user", async (req: AuthRequest, res) => {
  try {
    const contact = await prisma.clientContact.findUnique({
      where: { id: req.params.contactId },
    });
    if (!contact) return res.status(404).json({ error: "Contact not found" });

    const email = contact.email.trim().toLowerCase();
    const mappedCustomer = await prisma.customerUser.findFirst({
      where: { mappedClientContactId: contact.id },
      select: { id: true, email: true },
    });
    if (mappedCustomer) {
      return res.json({
        data: {
          adminUserId: mappedCustomer.id,
          email: mappedCustomer.email,
          alreadyExists: true,
        },
      });
    }
    const mappedUser = await prisma.adminUser.findFirst({
      where: { mappedClientContactId: contact.id },
      select: { id: true, email: true },
    });
    if (mappedUser) {
      return res.json({
        data: {
          adminUserId: mappedUser.id,
          email: mappedUser.email,
          alreadyExists: true,
        },
      });
    }

    const existing = await prisma.adminUser.findUnique({ where: { email } });
    if (existing) {
      if (existing.mappedClientContactId && existing.mappedClientContactId !== contact.id) {
        return res.status(409).json({
          error: "A user with this email exists but is mapped to a different contact",
        });
      }
      if (!existing.mappedClientContactId) {
        const updated = await prisma.adminUser.update({
          where: { id: existing.id },
          data: { mappedClientContactId: contact.id, role: "client" },
          select: { id: true, email: true },
        });
        return res.json({
          data: {
            adminUserId: updated.id,
            email: updated.email,
            alreadyExists: true,
            linkedContact: true,
          },
        });
      }
      return res.json({
        data: {
          adminUserId: existing.id,
          email: existing.email,
          alreadyExists: true,
        },
      });
    }

    const phone = `${contact.phoneCountryCode ?? ""} ${contact.phoneNumber ?? ""}`.trim() || "—";
    const tempPassword = randomBytes(12).toString("base64url");
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    const actorId = req.user?.impersonatorId ?? req.user?.id ?? null;
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.customerUser.create({
        data: {
          email,
          name: contact.name.trim(),
          phone,
          active: true,
          passwordHash,
          passwordNeedsReset: true,
          mfaEnabled: false,
          mappedClientContactId: contact.id,
        },
      });
      await tx.adminUser.create({
        data: {
          id: created.id,
          email,
          name: contact.name.trim(),
          phone,
          role: "client",
          active: true,
          passwordHash,
          passwordNeedsReset: true,
          mfaEnabled: false,
          mappedClientContactId: contact.id,
        },
      });
      const { logAdminUserCreated } = await import("../lib/admin-user-activity.js");
      await logAdminUserCreated(tx, created.id, actorId, `Client contact: ${email}`);
      return created;
    });

    const sendInvite = Boolean(req.body && typeof req.body === "object" && (req.body as { sendInvite?: boolean }).sendInvite);
    let inviteEmailSent = false;
    if (sendInvite) {
      try {
        await emailTbosUserInvite({
          to: user.email,
          name: user.name || user.email,
          temporaryPassword: tempPassword,
          context: "client",
        });
        inviteEmailSent = true;
      } catch (error) {
        console.error("Client invite email failed:", error);
      }
    }

    res.status(201).json({
      data: {
        adminUserId: user.id,
        email: user.email,
        inviteEmailSent,
        temporaryPassword: inviteEmailSent ? undefined : tempPassword,
        alreadyExists: false,
      },
    });
  } catch (error) {
    console.error("Error creating user from client contact:", error);
    res.status(500).json({ error: "Failed to create user" });
  }
});

router.get("/next-order", async (_req, res) => {
  try {
    const order = await allocateNextClientOrder();
    res.json({ data: { order } });
  } catch (error) {
    console.error("Error fetching next client order:", error);
    res.status(500).json({ error: "Failed to fetch next order" });
  }
});

router.get("/", async (req: AuthRequest, res) => {
  try {
    const tenantId = req.tenant?.tenantId;
    const rows = await prisma.client.findMany({
      where: tenantId ? { tenantId } : undefined,
      // Clients list is alphabetical by name (manual `order` still used for drag-reorder APIs).
      orderBy: [{ name: "asc" }],
      include: {
        contacts: {
          orderBy: [{ order: "asc" }, { name: "asc" }],
        },
        opportunities: {
          orderBy: [{ updatedAt: "desc" }],
          select: {
            id: true,
            name: true,
            amount: true,
            currency: true,
            status: true,
            active: true,
            updatedAt: true,
            owner: { select: { name: true, email: true } },
            stage: { select: { id: true, name: true, stageType: true } },
          },
        },
        contracts: {
          select: {
            id: true,
            contractNumber: true,
            title: true,
            status: true,
            consumed: true,
            contractValue: true,
            invoices: {
              where: { status: "AWAITING_PAYMENT" },
              select: { totalAmount: true, status: true },
            },
          },
        },
        _count: { select: { opportunities: true } },
      },
    });
    res.json({ data: rows.map(serializeClient) });
  } catch (error) {
    console.error("Error fetching clients:", error);
    res.status(500).json({ error: "Failed to fetch clients" });
  }
});

router.patch("/reorder", async (req, res) => {
  try {
    const body = z.object({ orderedIds: z.array(z.string().min(1)).min(1) }).parse(req.body);
    await prisma.$transaction(
      body.orderedIds.map((id, index) =>
        prisma.client.update({ where: { id }, data: { order: index + 1 } }),
      ),
    );
    res.json({ message: "Reordered" });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: "Validation error", details: error.errors });
    }
    console.error("Error reordering clients:", error);
    res.status(500).json({ error: "Failed to reorder clients" });
  }
});

router.patch("/:id/order", async (req, res) => {
  try {
    const body = z.object({ order: z.number().int() }).parse(req.body);
    const existing = await prisma.client.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: "Client not found" });
    }
    const row = await prisma.client.update({
      where: { id: req.params.id },
      data: { order: body.order },
      include: {
        contacts: {
          orderBy: [{ order: "asc" }, { name: "asc" }],
        },
        _count: { select: { opportunities: true } },
      },
    });
    res.json({ data: serializeClient(row) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: "Validation error", details: error.errors });
    }
    console.error("Error updating client order:", error);
    res.status(500).json({ error: "Failed to update client order" });
  }
});

router.get("/:id/support-available-contacts", async (req: AuthRequest, res) => {
  try {
    const clientId = req.params.id;
    if (!clientId) return res.status(400).json({ error: "Invalid id" });
    const contacts = await prisma.clientContact.findMany({
      where: { clientId },
      orderBy: { order: "asc" },
      select: { id: true, name: true, email: true, position: true },
    });
    const [adminUsers, customerUsers] = await Promise.all([
      prisma.adminUser.findMany({
        where: { mappedClientContactId: { in: contacts.map((c) => c.id) } },
        select: { id: true, email: true, mappedClientContactId: true },
      }),
      prisma.customerUser.findMany({
        where: { mappedClientContactId: { in: contacts.map((c) => c.id) } },
        select: { id: true, email: true, mappedClientContactId: true },
      }),
    ]);
    const userByContact = new Map<string, { id: string; email: string }>();
    for (const row of customerUsers) {
      if (row.mappedClientContactId) userByContact.set(row.mappedClientContactId, { id: row.id, email: row.email });
    }
    for (const row of adminUsers) {
      if (row.mappedClientContactId && !userByContact.has(row.mappedClientContactId)) {
        userByContact.set(row.mappedClientContactId, { id: row.id, email: row.email });
      }
    }
    res.json({
      data: contacts.map((c) => ({
        ...c,
        userRecord: userByContact.get(c.id) ?? null,
      })),
    });
  } catch (error) {
    console.error("Error fetching client support contacts:", error);
    res.status(500).json({ error: "Failed to fetch contacts" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    if (req.params.id === "next-order") {
      return res.status(404).json({ error: "Not found" });
    }
    const row = await prisma.client.findUnique({
      where: { id: req.params.id },
      include: {
        contacts: {
          orderBy: [{ order: "asc" }, { name: "asc" }],
        },
        opportunities: {
          orderBy: [{ active: "desc" }, { updatedAt: "desc" }],
          select: {
            id: true,
            name: true,
            amount: true,
            currency: true,
            status: true,
            active: true,
            updatedAt: true,
            owner: { select: { name: true, email: true } },
            stage: { select: { id: true, name: true, stageType: true } },
          },
        },
        contracts: {
          orderBy: [{ updatedAt: "desc" }],
          select: {
            id: true,
            contractNumber: true,
            title: true,
            status: true,
            consumed: true,
            contractValue: true,
            invoices: {
              where: { status: "AWAITING_PAYMENT" },
              select: { totalAmount: true, status: true },
            },
          },
        },
        _count: { select: { opportunities: true, contracts: true } },
      },
    });
    if (!row) return res.status(404).json({ error: "Not found" });

    const contactIds = row.contacts.map((c) => c.id);
    const users = contactIds.length
      ? await prisma.adminUser.findMany({
          where: { mappedClientContactId: { in: contactIds } },
          select: { id: true, mappedClientContactId: true },
        })
      : [];
    const userByContactId = new Map(
      users
        .filter((u) => u.mappedClientContactId)
        .map((u) => [u.mappedClientContactId as string, u.id]),
    );

    const data = serializeClient(row);
    const contacts = (row.contacts as Array<{
      id: string;
      name: string;
      email: string;
      position: string | null;
      phoneCountryCode: string;
      phoneNumber: string;
      order: number;
    }>).map((c) => ({
      id: c.id,
      name: c.name,
      email: c.email,
      position: c.position ?? "",
      phoneCountryCode: c.phoneCountryCode,
      phoneNumber: c.phoneNumber,
      order: c.order,
      adminUserId: userByContactId.get(c.id) ?? null,
    }));

    res.json({ data: { ...data, contacts } });
  } catch (error) {
    console.error("Error fetching client:", error);
    res.status(500).json({ error: "Failed to fetch client" });
  }
});

router.post("/", async (req, res) => {
  try {
    const data = clientSchema.parse(req.body);
    const order = data.order && data.order > 0 ? data.order : await allocateNextClientOrder();
    const tenantId = (req as AuthRequest).tenant?.tenantId ?? null;
    const row = await prisma.client.create({
      data: {
        tenantId,
        name: data.name,
        website: data.website ?? "",
        country: data.country,
        order,
        status: data.status,
        contacts: {
          create: data.contacts.map((contact, index) => ({
            tenantId,
            name: contact.name,
            email: contact.email,
            position: contact.position?.trim() || null,
            phoneCountryCode: contact.phoneCountryCode,
            phoneNumber: contact.phoneNumber,
            order: contact.order ?? index,
          })),
        },
      },
      include: {
        contacts: {
          orderBy: [{ order: "asc" }, { name: "asc" }],
        },
        _count: { select: { opportunities: true } },
      },
    });
    res.status(201).json({ data: serializeClient(row) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: "Validation error", details: error.errors });
    }
    console.error("Error creating client:", error);
    res.status(500).json({ error: "Failed to create client" });
  }
});

router.put("/:id", async (req, res) => {
  try {
    const data = clientSchema.partial().parse(req.body);
    const existing = await prisma.client.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: "Not found" });
    }

    const { contacts, ...clientFields } = data;

    await prisma.$transaction(async (tx) => {
      await tx.client.update({
        where: { id: req.params.id },
        data: clientFields,
      });

      if (contacts) {
        await tx.clientContact.deleteMany({ where: { clientId: req.params.id } });
        for (let index = 0; index < contacts.length; index++) {
          const contact = contacts[index]!;
          await tx.clientContact.create({
            data: {
              clientId: req.params.id,
              name: contact.name,
              email: contact.email,
              position: contact.position?.trim() || null,
              phoneCountryCode: contact.phoneCountryCode,
              phoneNumber: contact.phoneNumber,
              order: contact.order ?? index,
            },
          });
        }
      }
    });

    const row = await prisma.client.findUnique({
      where: { id: req.params.id },
      include: {
        contacts: {
          orderBy: [{ order: "asc" }, { name: "asc" }],
        },
        _count: { select: { opportunities: true } },
      },
    });
    res.json({ data: serializeClient(row!) });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: "Validation error", details: error.errors });
    }
    console.error("Error updating client:", error);
    res.status(500).json({ error: "Failed to update client" });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const jobCount = await prisma.jobListing.count({ where: { clientId: req.params.id } });
    if (jobCount > 0) {
      return res.status(409).json({
        error: "Cannot delete client while job listings reference it",
        jobCount,
      });
    }
    const oppCount = await prisma.opportunity.count({ where: { clientId: req.params.id } });
    if (oppCount > 0) {
      return res.status(409).json({
        error: "Cannot delete client while opportunities reference it",
        opportunityCount: oppCount,
      });
    }
    await prisma.client.delete({ where: { id: req.params.id } });
    res.json({ message: "Deleted" });
  } catch (error) {
    console.error("Error deleting client:", error);
    res.status(500).json({ error: "Failed to delete client" });
  }
});

export { router as clientRoutes };
