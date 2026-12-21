import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyEvent } from "aws-lambda";

jest.mock("../processPromotions/index", () => ({
  runWaitlistPromotionsForTenant: jest.fn(),
}));

jest.mock("../shared/waitlistPromotionActivation", () => {
  class WaitlistPromotionConflictError extends Error {
    readonly code = "promote_conflict" as const;
    constructor(message = "Wartelisten-Übernahme kollidierte mit einer parallelen Änderung.") {
      super(message);
      this.name = "WaitlistPromotionConflictError";
    }
  }
  return {
    WaitlistPromotionConflictError,
    activatePendingWaitlistSwap: jest.fn(),
    isTransactionConflict: jest.fn(),
  };
});

import { handler } from "./index";
import { runWaitlistPromotionsForTenant } from "../processPromotions/index";
import {
  activatePendingWaitlistSwap,
  WaitlistPromotionConflictError,
} from "../shared/waitlistPromotionActivation";

const dynamoMock = mockClient(DynamoDBClient);
const runPromotionsMock = runWaitlistPromotionsForTenant as jest.MockedFunction<
  typeof runWaitlistPromotionsForTenant
>;
const activateMock = activatePendingWaitlistSwap as jest.MockedFunction<
  typeof activatePendingWaitlistSwap
>;

beforeEach(() => {
  dynamoMock.reset();
  runPromotionsMock.mockReset();
  activateMock.mockReset();
  runPromotionsMock.mockResolvedValue({
    iterations: 0,
    promoted: 0,
    swaps: [],
    overrides: [],
  });
  activateMock.mockResolvedValue(undefined);
  process.env.COURSES_TABLE = "courses";
  process.env.OVERRIDES_TABLE = "overrides";
  process.env.SWAPS_TABLE = "swaps";
  process.env.MEMBERSHIPS_TABLE = "memberships";
  process.env.TENANTS_TABLE = "tenants";
  delete process.env.COURSE_ENROLLMENTS_TABLE;
  jest.useRealTimers();
});

function eventFor(params: {
  courseId?: string;
  date?: string;
  body?: unknown;
  userId?: string;
}): APIGatewayProxyEvent {
  return {
    pathParameters: {
      courseId: params.courseId ?? "2",
      date: params.date ?? "2099-06-23",
    },
    body: JSON.stringify(params.body ?? { participantId: "carol" }),
    requestContext: {
      authorizer: {
        jwt: { claims: { nickname: params.userId ?? "admin" } },
      },
    },
    headers: {},
  } as unknown as APIGatewayProxyEvent;
}

function membershipItem(role: string, userId = "admin") {
  return {
    tenantId: { S: "default-tenant" },
    userId: { S: userId },
    role: { S: role },
  };
}

function courseItem(overrides?: { capacity?: string; overbook?: string; time?: string }) {
  return {
    tenantId: { S: "default-tenant" },
    courseId: { S: "2" },
    id: { N: "2" },
    name: { S: "Ziel" },
    weekday: { S: "Tuesday" },
    time: { S: overrides?.time ?? "10:00" },
    capacity: { N: overrides?.capacity ?? "2" },
    overbookLimit: { N: overrides?.overbook ?? "0" },
    participants: { L: [{ S: "bob" }, { S: "dana" }] },
    dates: { L: [{ S: "2099-06-23" }] },
  };
}

function overrideItem(waitlist: string[] = ["carol"], guests = 0) {
  return {
    tenantId: { S: "default-tenant" },
    courseId_date: { S: "2_2099-06-23" },
    courseId: { S: "2" },
    date: { S: "2099-06-23" },
    participants: { L: [] },
    cancelledParticipants: { L: [] },
    swapped: { L: [] },
    waitlist: { L: waitlist.map((w) => ({ S: w })) },
    ...(guests > 0 ? { anonymousTrialCount: { N: String(guests) } } : {}),
  };
}

function pendingSwapItem() {
  return {
    tenantId: { S: "default-tenant" },
    user_swapId: { S: "carol#2099-06-16_1_2099-06-23_2" },
    participantId: { S: "carol" },
    fromCourseId: { N: "1" },
    fromDate: { S: "2099-06-16" },
    toCourseId: { N: "2" },
    toDate: { S: "2099-06-23" },
    status: { S: "pending" },
  };
}

function mockHappyReads(options?: {
  role?: string;
  staffOverCapacityMode?: string;
  capacity?: string;
  guests?: number;
  courseTime?: string;
}) {
  const role = options?.role ?? "admin";
  dynamoMock.on(GetItemCommand).callsFake((input) => {
    const table = input.TableName;
    if (table === "memberships") {
      return Promise.resolve({ Item: membershipItem(role) });
    }
    if (table === "tenants") {
      const settings =
        options?.staffOverCapacityMode != null
          ? { M: { staffOverCapacityMode: { S: options.staffOverCapacityMode } } }
          : { M: {} };
      return Promise.resolve({
        Item: { tenantId: { S: "default-tenant" }, settings },
      });
    }
    if (table === "courses") {
      return Promise.resolve({
        Item: courseItem({
          capacity: options?.capacity,
          time: options?.courseTime,
        }),
      });
    }
    if (table === "overrides") {
      return Promise.resolve({
        Item: overrideItem(["carol"], options?.guests ?? 0),
      });
    }
    return Promise.resolve({ Item: undefined });
  });

  dynamoMock.on(QueryCommand).callsFake((input) => {
    if (input.TableName === "swaps") {
      return Promise.resolve({ Items: [pendingSwapItem()] });
    }
    if (input.TableName === "courses") {
      return Promise.resolve({ Items: [courseItem({ capacity: options?.capacity })] });
    }
    if (input.TableName === "overrides") {
      return Promise.resolve({
        Items: [overrideItem(["carol"], options?.guests ?? 0)],
      });
    }
    return Promise.resolve({ Items: [] });
  });
}

describe("promoteWaitlist Lambda", () => {
  it("returns 403 when actor has no membership", async () => {
    dynamoMock.on(GetItemCommand).resolves({ Item: undefined });
    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(403);
    expect(activateMock).not.toHaveBeenCalled();
  });

  it("returns 403 for participant role", async () => {
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === "memberships") {
        return Promise.resolve({ Item: membershipItem("participant", "alice") });
      }
      return Promise.resolve({ Item: undefined });
    });
    const result = await handler(eventFor({ userId: "alice" }));
    expect(result.statusCode).toBe(403);
    expect(activateMock).not.toHaveBeenCalled();
  });

  it("returns 400 when participantId missing", async () => {
    const result = await handler(eventFor({ body: {} }));
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatch(/participantId/);
  });

  it("returns 400 when guests+roster would exceed with default block (#455/#457)", async () => {
    // capacity 2, stem bob+dana → occupancy 2, +1 promote → 3 > maxCapacity
    mockHappyReads({ capacity: "2", guests: 0 });
    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe("capacity_exceeded_blocked");
    expect(activateMock).not.toHaveBeenCalled();
  });

  it("returns 409 needs_confirm when studio mode is warn and no confirm", async () => {
    mockHappyReads({ capacity: "2", staffOverCapacityMode: "warn" });
    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).code).toBe("capacity_exceeded_needs_confirm");
    expect(activateMock).not.toHaveBeenCalled();
  });

  it("returns 409 cutoff_needs_ack without acknowledgeCutoff", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2099, 5, 23, 9, 30));
    // capacity high so gate passes; time 10:00 → in 60min cutoff
    mockHappyReads({ capacity: "10", courseTime: "10:00" });

    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).code).toBe("cutoff_needs_ack");
    expect(activateMock).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it("activates successfully with confirm + cutoff ack and sets exceededMaxCapacity", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2099, 5, 23, 9, 30));
    mockHappyReads({ capacity: "2", staffOverCapacityMode: "warn", courseTime: "10:00" });

    const result = await handler(
      eventFor({
        body: {
          participantId: "carol",
          confirmExceedMaxCapacity: true,
          acknowledgeCutoff: true,
        },
      }),
    );

    expect(result.statusCode).toBe(200);
    expect(activateMock).toHaveBeenCalledTimes(1);
    expect(runPromotionsMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(result.body);
    expect(body.exceededMaxCapacity).toBe(true);
    expect(body.acknowledgedCutoff).toBe(true);
    expect(body.promotionsRun).toBe(true);
    jest.useRealTimers();
  });

  it("returns 409 promote_conflict when activation races (#457)", async () => {
    mockHappyReads({ capacity: "10" });
    activateMock.mockRejectedValue(new WaitlistPromotionConflictError());

    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).code).toBe("promote_conflict");
    expect(runPromotionsMock).not.toHaveBeenCalled();
  });

  it("reinstates a cancellation return request without a pending swap (#453)", async () => {
    dynamoMock.on(UpdateItemCommand).resolves({});
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === "memberships") {
        return Promise.resolve({ Item: membershipItem("admin") });
      }
      if (input.TableName === "tenants") {
        return Promise.resolve({
          Item: { tenantId: { S: "default-tenant" }, settings: { M: {} } },
        });
      }
      if (input.TableName === "courses") {
        return Promise.resolve({
          Item: {
            ...courseItem({ capacity: "10" }),
            participants: { L: [{ S: "anton" }, { S: "bob" }] },
          },
        });
      }
      if (input.TableName === "overrides") {
        return Promise.resolve({
          Item: {
            ...overrideItem(["anton", "carol"]),
            cancelledParticipants: { L: [{ S: "anton" }] },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });

    const result = await handler(eventFor({ body: { participantId: "anton" } }));
    expect(result.statusCode).toBe(200);
    expect(activateMock).not.toHaveBeenCalled();
    expect(runPromotionsMock).toHaveBeenCalledTimes(1);

    const updates = dynamoMock.commandCalls(UpdateItemCommand);
    expect(updates).toHaveLength(1);
    const values = updates[0].args[0].input.ExpressionAttributeValues ?? {};
    expect(values[":cancelledParticipants"]).toEqual({ L: [] });
    expect(values[":waitlist"]).toEqual({ L: [{ S: "carol" }] });
    expect(values[":swapped"]).toEqual({ L: [] });
  });

  it("keeps an active origin swap whose target already happened (#479)", async () => {
    dynamoMock.on(UpdateItemCommand).resolves({});
    dynamoMock.on(DeleteItemCommand).resolves({});
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === "memberships") {
        return Promise.resolve({ Item: membershipItem("admin") });
      }
      if (input.TableName === "tenants") {
        return Promise.resolve({
          Item: { tenantId: { S: "default-tenant" }, settings: { M: {} } },
        });
      }
      if (input.TableName === "courses") {
        const courseId = input.Key?.courseId?.S;
        if (courseId === "2") {
          return Promise.resolve({
            Item: {
              tenantId: { S: "default-tenant" },
              courseId: { S: "2" },
              id: { N: "2" },
              name: { S: "Ziel" },
              weekday: { S: "Monday" },
              time: { S: "10:00" },
              capacity: { N: "10" },
              overbookLimit: { N: "0" },
              participants: { L: [] },
              dates: { L: [{ S: "2020-01-13" }] },
            },
          });
        }
        return Promise.resolve({
          Item: {
            tenantId: { S: "default-tenant" },
            courseId: { S: "1" },
            id: { N: "1" },
            name: { S: "Ursprung" },
            weekday: { S: "Monday" },
            time: { S: "10:00" },
            capacity: { N: "10" },
            overbookLimit: { N: "0" },
            participants: { L: [{ S: "anton" }, { S: "bob" }] },
            dates: { L: [{ S: "2099-06-16" }] },
          },
        });
      }
      if (input.TableName === "overrides") {
        return Promise.resolve({
          Item: {
            tenantId: { S: "default-tenant" },
            courseId_date: { S: "1_2099-06-16" },
            courseId: { S: "1" },
            date: { S: "2099-06-16" },
            participants: { L: [] },
            cancelledParticipants: { L: [{ S: "anton" }] },
            swapped: { L: [] },
            waitlist: { L: [{ S: "anton" }] },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });
    dynamoMock.on(QueryCommand).callsFake((input) => {
      if (input.TableName === "swaps") {
        return Promise.resolve({
          Items: [
            {
              tenantId: { S: "default-tenant" },
              user_swapId: { S: "anton#2099-06-16_1_2020-01-13_2" },
              participantId: { S: "anton" },
              fromCourseId: { N: "1" },
              fromDate: { S: "2099-06-16" },
              toCourseId: { N: "2" },
              toDate: { S: "2020-01-13" },
              status: { S: "active" },
            },
          ],
        });
      }
      if (input.TableName === "overrides") {
        return Promise.resolve({
          Items: [
            {
              tenantId: { S: "default-tenant" },
              courseId_date: { S: "2_2020-01-13" },
              courseId: { S: "2" },
              date: { S: "2020-01-13" },
              participants: { L: [] },
              cancelledParticipants: { L: [] },
              swapped: { L: [{ S: "anton" }] },
              waitlist: { L: [] },
              shortNoticeCancellations: { L: [] },
            },
          ],
        });
      }
      return Promise.resolve({ Items: [] });
    });

    const result = await handler(
      eventFor({
        courseId: "1",
        date: "2099-06-16",
        body: { participantId: "anton" },
      }),
    );
    expect(result.statusCode).toBe(200);

    const deletes = dynamoMock.commandCalls(DeleteItemCommand);
    expect(deletes).toHaveLength(0);

    const targetUpdates = dynamoMock.commandCalls(UpdateItemCommand).filter((call) => {
      const key = call.args[0].input.Key?.courseId_date?.S;
      return key === "2_2020-01-13";
    });
    expect(targetUpdates).toHaveLength(0);
  });

  it("returns 200 even when processPromotions fails after activate (#459)", async () => {
    mockHappyReads({ capacity: "10" });
    runPromotionsMock.mockRejectedValue(new Error("promo down"));

    const result = await handler(eventFor({}));
    expect(result.statusCode).toBe(200);
    expect(activateMock).toHaveBeenCalled();
    expect(JSON.parse(result.body).promotionsRun).toBe(false);
  });
});
