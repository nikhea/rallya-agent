import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { RallyaClient } from "@rallya/sdk";
import { getRallyaClient } from "../utils/rallya-client.js";

/**
 * User-intent tools: task-shaped composites over the granular library.
 *
 * The granular tools (list-my-attendees, list-my-orgs, get-event, …) force
 * multi-step discovery chains for questions with a single obvious answer.
 * Each tool here joins what one intent needs, so the model answers in ONE
 * call instead of searching + refetching across a turn. Add new intents in
 * this file following the same shape: one question, one call, enriched
 * result, description that names the question it answers.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OrgOwnership {
  id: string;
  name: string;
  slug: string;
  myRole: string;
}

/**
 * Index my orgs' events (including drafts) in ONE pass. The single source
 * of truth for ownership questions — never trust a remembered default-org
 * slug, always resolve live.
 */
async function indexMyOrgEvents(client: RallyaClient): Promise<{
  ownerByEventId: Map<string, { title: string; org: OrgOwnership }>;
  idBySlug: Map<string, string>;
  idByTitle: Map<string, string>;
}> {
  const ownerByEventId = new Map<string, { title: string; org: OrgOwnership }>();
  const idBySlug = new Map<string, string>();
  const idByTitle = new Map<string, string>();
  const orgs = await client.orgs.listMine();
  for (const org of orgs ?? []) {
    const owner: OrgOwnership = {
      id: org.id,
      name: org.name,
      slug: org.slug,
      myRole: org.role ?? "MEMBER",
    };
    let page = 1;
    for (;;) {
      const orgEvents = await client.events.listOrg(org.slug ?? org.id, {
        page,
        perPage: 100,
      });
      const items = orgEvents.items ?? [];
      for (const e of items) {
        ownerByEventId.set(e.id, { title: e.title, org: owner });
        const slug = (e as { slug?: string }).slug;
        if (typeof slug === "string") idBySlug.set(slug.toLowerCase(), e.id);
        idByTitle.set(e.title.toLowerCase(), e.id);
      }
      if (items.length < 100) break;
      page += 1;
    }
  }
  return { ownerByEventId, idBySlug, idByTitle };
}

/** My attendee passes, excluding cancelled ones. */
async function myActivePasses(client: RallyaClient) {
  const passes = await client.attendees.listMine({ page: 1, perPage: 100 });
  return (passes.items ?? []).filter((a) => a.status !== "CANCELLED");
}

const upcomingEventSchema = z.object({
  eventId: z.string().describe("Event UUID"),
  title: z.string().describe("Event title"),
  slug: z.string().optional().describe("Human-readable event slug"),
  status: z.string().describe("Event status (e.g. PUBLISHED)"),
  startsAt: z.string().optional().describe("ISO start datetime, if set"),
  endsAt: z.string().optional().describe("ISO end datetime, if set"),
  venue: z.string().optional().describe("Venue name, if set"),
  location: z.string().optional().describe("Location/area, if set"),
  attendeeStatus: z.string().describe("Your pass status (e.g. REGISTERED, CHECKED_IN)"),
  checkedIn: z.boolean().describe("Whether you already checked in"),
  orderId: z.string().optional().describe("Your order id, if any"),
});

export const getMyUpcomingEventsTool = createTool({
  id: "rallya-get-my-upcoming-events",
  description:
    "Answer 'what events do I have to attend', 'what are my upcoming events', or 'what tickets do I have' in ONE call. " +
    "Returns your attendee passes joined with event details (title, dates, venue, check-in state), future-first. " +
    "Do NOT chain list-my-attendees, list-my-orgs, or get-public-event for this question — this tool already joins them. " +
    "CALL AT MOST ONCE per question: present the returned list instead of refetching.",
  inputSchema: z.object({
    limit: z.number().int().min(1).max(100).optional().describe("Max events to return, defaults to 20"),
    includePast: z
      .boolean()
      .optional()
      .describe("Include already-ended events, defaults to false"),
  }),
  outputSchema: z.object({
    upcoming: z.array(upcomingEventSchema),
    totalPasses: z.number().describe("Your non-cancelled passes before date filtering"),
  }),
  execute: async ({ limit = 20, includePast = false }, context) => {
    const client = getRallyaClient(context?.requestContext);
    const mine = await myActivePasses(client);
    const now = Date.now();
    const seen = new Set<string>();
    const upcoming: z.infer<typeof upcomingEventSchema>[] = [];
    for (const pass of mine) {
      if (seen.has(pass.eventId)) continue;
      seen.add(pass.eventId);
      let event: {
        id: string;
        title: string;
        slug?: string;
        status: string;
        startsAt?: string;
        endsAt?: string;
        venue?: string;
        location?: string;
      } | null = null;
      try {
        event = await client.events.getPublic(pass.eventId);
      } catch {
        continue;
      }
      if (!event || event.status === "CANCELLED") continue;
      const end = event.endsAt ?? event.startsAt;
      if (!includePast && end && Date.parse(end) < now) continue;
      upcoming.push({
        eventId: event.id,
        title: event.title,
        slug: event.slug,
        status: event.status,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        venue: event.venue,
        location: event.location,
        attendeeStatus: pass.status,
        checkedIn: !!pass.checkedInAt,
        orderId: pass.orderId,
      });
      if (upcoming.length >= limit) break;
    }
    upcoming.sort((a, b) => {
      const ta = a.startsAt ? Date.parse(a.startsAt) : Number.MAX_SAFE_INTEGER;
      const tb = b.startsAt ? Date.parse(b.startsAt) : Number.MAX_SAFE_INTEGER;
      return ta - tb;
    });
    return { upcoming, totalPasses: mine.length };
  },
});

const eventOrganizerSchema = z.object({
  found: z.boolean().describe("Whether the event was matched to one of your organizations"),
  eventId: z.string().describe("Resolved event UUID"),
  eventTitle: z.string().describe("Event title"),
  organization: z
    .object({
      id: z.string().describe("Org UUID"),
      name: z.string().describe("Org display name"),
      slug: z.string().describe("Org slug"),
      myRole: z.string().describe("Your role in this org (e.g. OWNER, ADMIN, MEMBER)"),
    })
    .optional()
    .describe("Present when the event belongs to one of your orgs"),
  message: z
    .string()
    .optional()
    .describe("Human-readable explanation when the organizer is not visible"),
});

export const getEventOrganizerTool = createTool({
  id: "rallya-get-event-organizer",
  description:
    "Answer 'who created this event', 'which organization owns this event', or 'who is the organizer' in ONE call. " +
    "Accepts an event UUID, slug, or title; resolves it and returns the owning organization (name, slug, your role). " +
    "Do NOT chain list-my-orgs, list-org-events, or get-public-event for this question — this tool already joins them. " +
    "CALL AT MOST ONCE per question: if found is false, plainly say the event belongs to another organizer instead of refetching.",
  inputSchema: z.object({
    event: z.string().describe("Event UUID, slug, or title (e.g. 'kit-fest')"),
  }),
  outputSchema: eventOrganizerSchema,
  execute: async ({ event }, context) => {
    const client = getRallyaClient(context?.requestContext);
    const query = event.trim();
    const { ownerByEventId, idBySlug, idByTitle } = await indexMyOrgEvents(client);
    // 2. Resolve the reference: UUID, then slug/title against my events
    // (drafts included), then public search as a last resort.
    let eventId: string | null = null;
    let eventTitle = query;
    if (UUID_RE.test(query)) {
      eventId = query;
      const known = ownerByEventId.get(query);
      if (known) eventTitle = known.title;
    } else {
      const hitId =
        idBySlug.get(query.toLowerCase()) ?? idByTitle.get(query.toLowerCase());
      if (hitId) {
        eventId = hitId;
        eventTitle = ownerByEventId.get(hitId)?.title ?? query;
      }
    }
    // 3. Attribute.
    if (eventId) {
      const owned = ownerByEventId.get(eventId);
      if (owned) {
        return {
          found: true,
          eventId,
          eventTitle: owned.title,
          organization: owned.org,
        };
      }
      try {
        const details = await client.events.getPublic(eventId);
        eventTitle = details.title ?? eventTitle;
      } catch {
        // Unpublished or inaccessible — fall through to the honest answer.
      }
      return {
        found: false,
        eventId,
        eventTitle,
        message:
          `'${eventTitle}' is not in any of your organizations — it belongs to another organizer, so their identity is not visible to you.`,
      };
    }
    const found = await client.events.listPublic({ q: query, perPage: 10 });
    const items = found.items ?? [];
    const exact =
      items.find((e) => e.slug.toLowerCase() === query.toLowerCase()) ??
      items.find((e) => e.title.toLowerCase() === query.toLowerCase()) ??
      items[0];
    if (!exact) {
      return {
        found: false,
        eventId: query,
        eventTitle: query,
        message: `No event matches '${query}'.`,
      };
    }
    return {
      found: false,
      eventId: exact.id,
      eventTitle: exact.title,
      message:
        `'${exact.title}' is not in any of your organizations — it belongs to another organizer, so their identity is not visible to you.`,
    };
  },
});

const eventDetailsSchema = z.object({
  found: z.boolean().describe("Whether the event was resolved"),
  event: z
    .object({
      id: z.string().describe("Event UUID"),
      title: z.string().describe("Event title"),
      slug: z.string().optional().describe("Human-readable slug"),
      description: z.string().optional().describe("Event description, if set"),
      status: z.string().describe("Event status (e.g. PUBLISHED, DRAFT)"),
      startsAt: z.string().optional().describe("ISO start datetime, if set"),
      endsAt: z.string().optional().describe("ISO end datetime, if set"),
      venue: z.string().optional().describe("Venue name, if set"),
      location: z.string().optional().describe("Location/area, if set"),
      capacity: z.number().optional().describe("Capacity, if set"),
    })
    .optional()
    .describe("Full event details when resolved"),
  organization: z
    .object({
      id: z.string().describe("Org UUID"),
      name: z.string().describe("Org display name"),
      slug: z.string().describe("Org slug"),
      myRole: z.string().describe("Your role in this org, if you belong to it"),
    })
    .optional()
    .describe("Owning organization when it is (or contains) one of your orgs"),
  attendance: z
    .object({
      status: z.string().describe("Your pass status (e.g. REGISTERED, CHECKED_IN)"),
      checkedIn: z.boolean().describe("Whether you already checked in"),
      ticketName: z.string().optional().describe("Your ticket type name, if known"),
      orderStatus: z.string().optional().describe("Your order status, if known"),
    })
    .nullable()
    .describe("Your attendance, or null when you hold no pass for this event"),
  message: z
    .string()
    .optional()
    .describe("Human-readable explanation when the event cannot be resolved"),
});

export const getMyEventDetailsTool = createTool({
  id: "rallya-get-my-event-details",
  description:
    "Answer 'tell me about this event', 'event details', or 'what do I need to know as an attendee' in ONE call. " +
    "Accepts an event UUID, slug, or title (omit it for your nearest upcoming event) and returns full event details " +
    "plus the owning organization plus your attendance (pass status, check-in, ticket, order). " +
    "Do NOT chain get-public-event, list-my-orgs, list-my-attendees, or list-public-tickets for this — this tool already joins them. " +
    "CALL AT MOST ONCE per question: present the returned details instead of refetching.",
  inputSchema: z.object({
    event: z
      .string()
      .optional()
      .describe("Event UUID, slug, or title. Omit for your nearest upcoming event."),
  }),
  outputSchema: eventDetailsSchema,
  execute: async ({ event }, context) => {
    const client = getRallyaClient(context?.requestContext);
    const { ownerByEventId, idBySlug, idByTitle } = await indexMyOrgEvents(client);
    const passes = await myActivePasses(client);

    // 1. Resolve the event id.
    let eventId: string | null = null;
    if (event !== undefined) {
      const query = event.trim();
      if (UUID_RE.test(query)) {
        eventId = query;
      } else {
        eventId = idBySlug.get(query.toLowerCase()) ?? idByTitle.get(query.toLowerCase()) ?? null;
      }
    }
    if (!eventId) {
      // Default: first pass's event (pass list order).
      eventId = passes[0]?.eventId ?? null;
    }
    if (!eventId) {
      // No passes at all: try the literal reference publicly.
      if (event !== undefined) {
        const query = event.trim();
        const found = await client.events.listPublic({ q: query, perPage: 5 });
        const exact =
          (found.items ?? []).find((e) => e.slug.toLowerCase() === query.toLowerCase()) ??
          (found.items ?? []).find((e) => e.title.toLowerCase() === query.toLowerCase()) ??
          (found.items ?? [])[0];
        if (exact) eventId = exact.id;
      }
      if (!eventId) {
        return {
          found: false,
          event: undefined,
          organization: undefined,
          attendance: null,
          message: "You hold no passes and no event matched — nothing to show.",
        };
      }
    }

    // 2. Full details: org-scoped when mine (complete fields), else public.
    const owned = ownerByEventId.get(eventId);
    let details: {
      id: string;
      title: string;
      slug?: string;
      description?: string;
      status: string;
      startsAt?: string;
      endsAt?: string;
      venue?: string;
      location?: string;
      capacity?: number;
    };
    try {
      details = owned
        ? await client.events.get(owned.org.slug ?? owned.org.id, eventId)
        : await client.events.getPublic(eventId);
    } catch {
      return {
        found: false,
        event: undefined,
        organization: undefined,
        attendance: null,
        message: `Event '${eventId}' is not accessible (unpublished or another organizer's private event).`,
      };
    }

    // 3. My attendance for this event (first pass wins).
    const pass = passes.find((p) => p.eventId === eventId);
    let attendance: z.infer<typeof eventDetailsSchema>["attendance"] = null;
    if (pass) {
      let ticketName: string | undefined;
      let orderStatus: string | undefined;
      try {
        if (pass.orderId) {
          const order = await client.orders.get(pass.orderId);
          orderStatus = order.status;
          // SDK types say TicketType[] but the route returns a Page envelope:
          // handle both shapes at runtime.
          const ticketsRaw = (await client.tickets.listPublic(eventId)) as unknown;
          const tickets = (
            Array.isArray(ticketsRaw)
              ? ticketsRaw
              : ((ticketsRaw as { items?: { id: string; name?: string }[] }).items ?? [])
          ) as { id: string; name?: string }[];
          ticketName = tickets.find((t) => t.id === order.ticketTypeId)?.name;
        } else {
          const ticketsRaw = (await client.tickets.listPublic(eventId)) as unknown;
          const tickets = (
            Array.isArray(ticketsRaw)
              ? ticketsRaw
              : ((ticketsRaw as { items?: { id: string; name?: string }[] }).items ?? [])
          ) as { id: string; name?: string }[];
          ticketName = tickets[0]?.name;
        }
      } catch {
        // Attendance basics still stand without ticket/order enrichment.
      }
      attendance = {
        status: pass.status,
        checkedIn: !!pass.checkedInAt,
        ticketName,
        orderStatus,
      };
    }

    return {
      found: true,
      event: {
        id: details.id,
        title: details.title,
        slug: details.slug,
        description: details.description,
        status: details.status,
        startsAt: details.startsAt,
        endsAt: details.endsAt,
        venue: details.venue,
        location: details.location,
        capacity: details.capacity,
      },
      organization: owned?.org,
      attendance,
    };
  },
});

export const intentTools = {
  getMyUpcomingEventsTool,
  getEventOrganizerTool,
  getMyEventDetailsTool,
};
