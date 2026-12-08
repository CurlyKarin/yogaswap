import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBClient,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import type { Course, CourseDateOverride, Swap } from "@yogaswap/shared";
import { activatePendingWaitlistSwap } from "./waitlistPromotionActivation";

jest.mock("./notifications/waitlistPromotionNotification", () => ({
  notifyWaitlistPromotion: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("./participantResolver", () => ({
  resolveParticipantRefAliases: jest.fn(async (_c, _t, _tenant, user: string) => [user]),
}));

const dynamoMock = mockClient(DynamoDBClient);

const targetCourse: Course = {
  id: 2,
  name: "Ziel",
  weekday: "Monday",
  time: "10:00",
  capacity: 2,
  overbookLimit: 0,
  participants: ["bob"],
  dates: ["2099-06-23"],
};

const originCourse: Course = {
  id: 1,
  name: "Ursprung",
  weekday: "Monday",
  time: "18:00",
  capacity: 4,
  overbookLimit: 0,
  participants: ["carol"],
  dates: ["2099-06-16"],
};

const pendingSwap: Swap = {
  participantId: "carol",
  fromCourseId: 1,
  fromDate: "2099-06-16",
  toCourseId: 2,
  toDate: "2099-06-23",
  status: "pending",
};

beforeEach(() => {
  dynamoMock.reset();
  process.env.SWAPS_TABLE = "swaps";
  process.env.OVERRIDES_TABLE = "overrides";
  process.env.PARTICIPANTS_TABLE = "participants";
  delete process.env.COURSES_TABLE;
  delete process.env.SES_SOURCE_EMAIL;
});

describe("activatePendingWaitlistSwap (#457)", () => {
  it("aktiviert Swap und Ziel-Override atomar per TransactWrite", async () => {
    dynamoMock.on(TransactWriteItemsCommand).resolves({});
    dynamoMock.on(UpdateItemCommand).resolves({});

    const targetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-23",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: ["carol"],
      anonymousTrialCount: 0,
    };
    const originOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: [],
    };

    await activatePendingWaitlistSwap({
      client: dynamoMock as unknown as DynamoDBClient,
      tenantId: "default-tenant",
      actorUserId: "admin",
      correspondingSwap: pendingSwap,
      targetOverride,
      targetCourse,
      allOverrides: [originOverride, targetOverride],
      courses: [originCourse, targetCourse],
      allEnrollments: [],
      pendingSwaps: [pendingSwap],
    });

    const transactCalls = dynamoMock.commandCalls(TransactWriteItemsCommand);
    expect(transactCalls).toHaveLength(1);
    const items = transactCalls[0].args[0].input.TransactItems ?? [];
    expect(items).toHaveLength(2);

    const swapUpdate = items[0].Update;
    expect(swapUpdate?.ConditionExpression).toMatch(/#status\s*=\s*:pending/);
    expect(swapUpdate?.ExpressionAttributeValues?.[":status"] ?? swapUpdate?.ExpressionAttributeValues?.[":active"]).toBeTruthy();

    const overrideUpdate = items[1].Update;
    expect(overrideUpdate?.ConditionExpression).toMatch(/size\(#waitlist\)/);
    expect(overrideUpdate?.ConditionExpression).toMatch(/size\(#swapped\)/);
    expect(overrideUpdate?.ExpressionAttributeValues?.[":waitlist"]?.L).toEqual([]);
    expect(overrideUpdate?.ExpressionAttributeValues?.[":swapped"]?.L).toEqual([{ S: "carol" }]);

    // Kein sequentielles Swap-Update mehr vor dem Override
    const bareSwapUpdates = dynamoMock
      .commandCalls(UpdateItemCommand)
      .filter((c) => c.args[0].input.TableName === "swaps");
    expect(bareSwapUpdates).toHaveLength(0);
  });

  it("wirft weiter bei TransactionCanceledException (Handler → 409)", async () => {
    const conflict = Object.assign(new Error("Transaction cancelled"), {
      name: "TransactionCanceledException",
    });
    dynamoMock.on(TransactWriteItemsCommand).rejects(conflict);

    const targetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-23",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: ["carol"],
    };

    await expect(
      activatePendingWaitlistSwap({
        client: dynamoMock as unknown as DynamoDBClient,
        tenantId: "default-tenant",
        actorUserId: "admin",
        correspondingSwap: pendingSwap,
        targetOverride,
        targetCourse,
        allOverrides: [targetOverride],
        courses: [originCourse, targetCourse],
        allEnrollments: [],
        pendingSwaps: [pendingSwap],
      }),
    ).rejects.toMatchObject({ name: "WaitlistPromotionConflictError", code: "promote_conflict" });

    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });
});
